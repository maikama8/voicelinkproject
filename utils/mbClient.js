const axios = require('axios');
const config = require('../config/environment');
const logger = require('./logger');
const redisClient = require('./redis');

class CircuitBreaker {
  constructor(threshold = 5, timeout = 60000) {
    this.threshold = threshold;
    this.timeout = timeout;
    this.failureCount = 0;
    this.lastFailureTime = null;
    this.state = 'CLOSED'; // CLOSED, OPEN, HALF_OPEN
  }

  async execute(operation) {
    if (this.state === 'OPEN') {
      if (Date.now() - this.lastFailureTime > this.timeout) {
        this.state = 'HALF_OPEN';
      } else {
        throw new Error('Circuit breaker is OPEN');
      }
    }

    try {
      const result = await operation();
      this.onSuccess();
      return result;
    } catch (error) {
      this.onFailure();
      throw error;
    }
  }

  onSuccess() {
    this.failureCount = 0;
    this.state = 'CLOSED';
  }

  onFailure() {
    this.failureCount++;
    this.lastFailureTime = Date.now();
    if (this.failureCount >= this.threshold) {
      this.state = 'OPEN';
    }
  }
}

class MagnusBillingClient {
  constructor(options = {}) {
    const mbConfig = config.magnusBilling;
    
    this.baseURL = options.baseURL || mbConfig.baseURL;
    this.apiKey = options.apiKey || mbConfig.apiKey;
    this.apiSecret = options.apiSecret || mbConfig.apiSecret;
    this.timeout = options.timeout || mbConfig.timeout;
    this.retryAttempts = options.retryAttempts || mbConfig.retryAttempts;
    this.retryDelay = options.retryDelay || mbConfig.retryDelay;
    
    if (!this.baseURL) {
      throw new Error('MagnusBilling API base URL is required');
    }

    this.http = axios.create({
      baseURL: this.baseURL,
      timeout: this.timeout,
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      }
    });

    this.circuitBreaker = new CircuitBreaker();
    this.setupInterceptors();
  }

  setupInterceptors() {
    // Request interceptor for authentication
    this.http.interceptors.request.use(
      (config) => {
        const headers = this.getAuthHeaders();
        config.headers = { ...config.headers, ...headers };
        
        logger.debug(`MB API Request: ${config.method?.toUpperCase()} ${config.url}`);
        return config;
      },
      (error) => {
        logger.error('MB API Request Error:', error);
        return Promise.reject(error);
      }
    );

    // Response interceptor for error handling
    this.http.interceptors.response.use(
      (response) => {
        logger.debug(`MB API Response: ${response.status} ${response.config.url}`);
        return response;
      },
      (error) => {
        logger.error('MB API Response Error:', {
          url: error.config?.url,
          status: error.response?.status,
          message: error.message,
          data: error.response?.data
        });
        return Promise.reject(error);
      }
    );
  }

  getAuthHeaders() {
    const headers = {};
    
    // MagnusBilling typically uses these authentication methods:
    
    // 1. API Key authentication (most common)
    if (this.apiKey) {
      headers['api_key'] = this.apiKey;
      headers['api_secret'] = this.apiSecret || '';
    }
    
    // 2. Alternative header format
    if (this.apiKey && this.apiSecret) {
      headers['X-API-KEY'] = this.apiKey;
      headers['X-API-SECRET'] = this.apiSecret;
    }
    
    // 3. Bearer token (if using session-based auth)
    if (this.apiKey && !this.apiSecret) {
      headers['Authorization'] = `Bearer ${this.apiKey}`;
    }
    
    return headers;
  }

  async retryOperation(operation, attempts = this.retryAttempts) {
    for (let i = 0; i < attempts; i++) {
      try {
        return await this.circuitBreaker.execute(operation);
      } catch (error) {
        const isLastAttempt = i === attempts - 1;
        const shouldRetry = this.shouldRetry(error);
        
        if (isLastAttempt || !shouldRetry) {
          throw error;
        }
        
        const delay = this.calculateDelay(i);
        logger.warn(`MB API retry attempt ${i + 1}/${attempts} after ${delay}ms delay`);
        await this.sleep(delay);
      }
    }
  }

  shouldRetry(error) {
    // Retry on network errors, timeouts, and 5xx server errors
    if (!error.response) return true; // Network error
    const status = error.response.status;
    return status >= 500 || status === 429; // Server error or rate limit
  }

  calculateDelay(attempt) {
    // Exponential backoff with jitter
    const baseDelay = this.retryDelay;
    const exponentialDelay = baseDelay * Math.pow(2, attempt);
    const jitter = Math.random() * 1000;
    return Math.min(exponentialDelay + jitter, 30000); // Max 30 seconds
  }

  sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  async request(method, path, options = {}) {
    const operation = async () => {
      const response = await this.http.request({
        method,
        url: path,
        ...options
      });
      return response.data;
    };

    return this.retryOperation(operation);
  }

  // Cache helper methods
  async getCached(key, fetchFunction, ttl = 300) {
    try {
      const cached = await redisClient.get(key);
      if (cached) {
        return JSON.parse(cached);
      }
    } catch (error) {
      logger.warn('Cache get error:', error);
    }

    const data = await fetchFunction();
    
    try {
      await redisClient.set(key, JSON.stringify(data), ttl);
    } catch (error) {
      logger.warn('Cache set error:', error);
    }

    return data;
  }

  // Authentication endpoints - MagnusBilling specific
  async login(credentials) {
    // MagnusBilling typically uses /mbilling/index.php/api/login or similar
    const path = process.env.MB_AUTH_LOGIN_PATH || '/mbilling/index.php/api/login';
    return this.request('POST', path, { data: credentials });
  }

  async signup(userData) {
    // MagnusBilling user creation endpoint
    const path = process.env.MB_AUTH_SIGNUP_PATH || '/mbilling/index.php/api/user';
    return this.request('POST', path, { data: userData });
  }

  async getProfile(token) {
    // MagnusBilling user info endpoint
    const path = process.env.MB_AUTH_PROFILE_PATH || '/mbilling/index.php/api/user/read';
    return this.request('GET', path, {
      headers: { Authorization: `Bearer ${token}` }
    });
  }

  async refreshToken(token) {
    // MagnusBilling token refresh (if supported)
    return this.request('POST', '/mbilling/index.php/api/login/refresh', {
      data: { token }
    });
  }

  // Customer management endpoints - MagnusBilling specific
  async getCustomer(customerId) {
    const cacheKey = `customer:${customerId}`;
    return this.getCached(cacheKey, async () => {
      return this.request('GET', `/mbilling/index.php/api/user/read/${customerId}`);
    });
  }

  async updateCustomer(customerId, data) {
    const result = await this.request('PUT', `/mbilling/index.php/api/user/update/${customerId}`, { data });
    // Invalidate cache
    await redisClient.del(`customer:${customerId}`);
    return result;
  }

  async createCustomer(customerData) {
    return this.request('POST', '/mbilling/index.php/api/user/create', { data: customerData });
  }

  async getCustomerBalance(customerId) {
    return this.request('GET', `/mbilling/index.php/api/user/read/${customerId}`, {
      params: { fields: 'credit' }
    });
  }

  async listCustomers(params = {}) {
    return this.request('GET', '/mbilling/index.php/api/user', { params });
  }

  // Billing endpoints - MagnusBilling specific
  async addCredit(customerId, amount, transactionData = {}) {
    return this.request('POST', '/mbilling/index.php/api/refill/create', {
      data: { 
        id_user: customerId, 
        credit: amount, 
        description: transactionData.description || 'Credit purchase',
        ...transactionData 
      }
    });
  }

  async getPaymentHistory(customerId, params = {}) {
    return this.request('GET', `/mbilling/index.php/api/refill`, {
      params: { id_user: customerId, ...params }
    });
  }

  async generateInvoice(customerId, period) {
    return this.request('GET', `/mbilling/index.php/api/call`, {
      params: { 
        id_user: customerId,
        startdate: period.startDate,
        stopdate: period.endDate,
        export: 'pdf'
      }
    });
  }

  async getRatePlans(params = {}) {
    const cacheKey = `rate_plans:${JSON.stringify(params)}`;
    return this.getCached(cacheKey, async () => {
      return this.request('GET', '/mbilling/index.php/api/rate', { params });
    }, 1800); // Cache for 30 minutes
  }

  // SIP account endpoints - MagnusBilling specific
  async getSipAccounts(customerId) {
    return this.request('GET', '/mbilling/index.php/api/sip', {
      params: { id_user: customerId }
    });
  }

  async createSipAccount(customerId, config = {}) {
    return this.request('POST', '/mbilling/index.php/api/sip/create', {
      data: { 
        id_user: customerId,
        name: config.username || `sip_${customerId}_${Date.now()}`,
        secret: config.password || this.generateSipPassword(),
        ...config 
      }
    });
  }

  async updateSipAccount(accountId, data) {
    return this.request('PUT', `/mbilling/index.php/api/sip/update/${accountId}`, { data });
  }

  async resetSipCredentials(accountId) {
    const newPassword = this.generateSipPassword();
    return this.request('PUT', `/mbilling/index.php/api/sip/update/${accountId}`, { 
      data: { secret: newPassword }
    });
  }

  async getSipStatus(accountId) {
    return this.request('GET', `/mbilling/index.php/api/sip/read/${accountId}`);
  }

  // DID management endpoints - MagnusBilling specific
  async getAvailableDids(params = {}) {
    const cacheKey = `available_dids:${JSON.stringify(params)}`;
    return this.getCached(cacheKey, async () => {
      return this.request('GET', '/mbilling/index.php/api/did', { 
        params: { ...params, reserved: 0, activated: 0 }
      });
    }, 600); // Cache for 10 minutes
  }

  async purchaseDid(customerId, didNumber, config = {}) {
    return this.request('PUT', `/mbilling/index.php/api/did/update/${didNumber}`, {
      data: { 
        id_user: customerId,
        reserved: 1,
        activated: 1,
        ...config 
      }
    });
  }

  async getCustomerDids(customerId) {
    return this.request('GET', `/mbilling/index.php/api/did`, {
      params: { id_user: customerId }
    });
  }

  async updateDidRouting(didId, routingRules) {
    return this.request('PUT', `/mbilling/index.php/api/did/update/${didId}`, {
      data: routingRules
    });
  }

  async getDidCallLogs(didId, params = {}) {
    return this.request('GET', `/mbilling/index.php/api/call`, { 
      params: { did: didId, ...params }
    });
  }

  // Call history endpoints - MagnusBilling specific
  async getCallHistory(customerId, params = {}) {
    return this.request('GET', '/mbilling/index.php/api/call', {
      params: { id_user: customerId, ...params }
    });
  }

  async getCallStatistics(customerId, params = {}) {
    return this.request('GET', '/mbilling/index.php/api/call', {
      params: { 
        id_user: customerId, 
        stats: 1,
        ...params 
      }
    });
  }

  async generateCallReport(customerId, format, params = {}) {
    return this.request('GET', '/mbilling/index.php/api/call', {
      params: { 
        id_user: customerId, 
        export: format,
        ...params 
      }
    });
  }

  // Admin endpoints - MagnusBilling specific
  async getSystemStatistics() {
    const cacheKey = 'system_stats';
    return this.getCached(cacheKey, async () => {
      return this.request('GET', '/mbilling/index.php/api/dashboard');
    }, 300); // Cache for 5 minutes
  }

  async updateRatePlan(ratePlanId, data) {
    const result = await this.request('PUT', `/mbilling/index.php/api/rate/update/${ratePlanId}`, { data });
    // Invalidate rate plans cache
    const keys = await redisClient.getClient()?.keys('rate_plans:*') || [];
    for (const key of keys) {
      await redisClient.del(key);
    }
    return result;
  }

  async bulkUpdateRates(updates) {
    return this.request('POST', '/mbilling/index.php/api/rate/bulk', { data: updates });
  }

  // Health check
  async ping() {
    return this.request('GET', '/mbilling/index.php/api/status');
  }

  // Helper method for SIP password generation
  generateSipPassword() {
    return require('crypto').randomBytes(8).toString('hex');
  }

  async healthCheck() {
    try {
      await this.ping();
      return { status: 'healthy', timestamp: new Date().toISOString() };
    } catch (error) {
      return { 
        status: 'unhealthy', 
        error: error.message, 
        timestamp: new Date().toISOString() 
      };
    }
  }
}

// Create singleton instance
let mbClient = null;

const createMBClient = (options = {}) => {
  if (!mbClient) {
    mbClient = new MagnusBillingClient(options);
  }
  return mbClient;
};

const getMBClient = () => {
  if (!mbClient) {
    mbClient = createMBClient();
  }
  return mbClient;
};

module.exports = {
  MagnusBillingClient,
  createMBClient,
  getMBClient
};
const stripe = require('stripe');
const { PayPalApi } = require('@paypal/paypal-server-sdk');
const { getMBClient } = require('../utils/mbClient');
const redisClient = require('../utils/redis');
const logger = require('../utils/logger');
const config = require('../config/environment');
const { 
  ValidationError,
  PaymentError,
  MagnusBillingError,
  NotFoundError 
} = require('../middleware/errorHandler');

class BillingService {
  constructor() {
    this.mbClient = getMBClient();
    this.initializePaymentProcessors();
  }

  initializePaymentProcessors() {
    // Initialize Stripe
    if (config.payments.stripe.secretKey) {
      this.stripe = stripe(config.payments.stripe.secretKey);
    }

    // Initialize PayPal
    if (config.payments.paypal.clientId && config.payments.paypal.clientSecret) {
      this.paypal = new PayPalApi({
        clientId: config.payments.paypal.clientId,
        clientSecret: config.payments.paypal.clientSecret,
        environment: config.payments.paypal.environment
      });
    }
  }

  /**
   * Process payment and add credit to customer account
   */
  async processPayment(customerId, amount, paymentMethod, paymentData) {
    try {
      if (!customerId) {
        throw new ValidationError('Customer ID is required');
      }

      if (!amount || amount <= 0) {
        throw new ValidationError('Valid amount is required');
      }

      if (!paymentMethod || !['stripe', 'paypal'].includes(paymentMethod)) {
        throw new ValidationError('Valid payment method is required (stripe or paypal)');
      }

      // Validate minimum and maximum amounts
      if (amount < 1) {
        throw new ValidationError('Minimum payment amount is $1.00');
      }

      if (amount > 10000) {
        throw new ValidationError('Maximum payment amount is $10,000.00');
      }

      logger.info(`Processing payment: ${customerId}, ${amount}, ${paymentMethod}`);

      let paymentResult;
      
      // Process payment based on method
      if (paymentMethod === 'stripe') {
        paymentResult = await this.processStripePayment(amount, paymentData);
      } else if (paymentMethod === 'paypal') {
        paymentResult = await this.processPayPalPayment(amount, paymentData);
      }

      // Add credit to MagnusBilling account
      const creditResult = await this.addCredit(customerId, amount, {
        transactionId: paymentResult.transactionId,
        paymentMethod,
        paymentProcessor: paymentMethod,
        processorTransactionId: paymentResult.processorTransactionId,
        status: 'completed',
        processedAt: new Date().toISOString()
      });

      // Clear balance cache
      await redisClient.del(`balance:${customerId}`);

      logger.info(`Payment processed successfully: ${paymentResult.transactionId}`);

      return {
        success: true,
        transactionId: paymentResult.transactionId,
        amount,
        currency: 'USD',
        paymentMethod,
        status: 'completed',
        message: 'Payment processed successfully'
      };
    } catch (error) {
      logger.error('Payment processing error:', error);
      
      if (error instanceof ValidationError || error instanceof PaymentError) {
        throw error;
      }
      
      throw new PaymentError('Payment processing failed', paymentMethod, error);
    }
  }

  /**
   * Process Stripe payment
   */
  async processStripePayment(amount, paymentData) {
    try {
      if (!this.stripe) {
        throw new PaymentError('Stripe is not configured');
      }

      const { paymentMethodId, customerId } = paymentData;

      if (!paymentMethodId) {
        throw new ValidationError('Stripe payment method ID is required');
      }

      // Create payment intent
      const paymentIntent = await this.stripe.paymentIntents.create({
        amount: Math.round(amount * 100), // Convert to cents
        currency: 'usd',
        payment_method: paymentMethodId,
        confirmation_method: 'manual',
        confirm: true,
        return_url: `${config.urls.baseUrl}/payment/stripe/return`,
        metadata: {
          customerId,
          type: 'credit_purchase'
        }
      });

      if (paymentIntent.status === 'succeeded') {
        return {
          transactionId: this.generateTransactionId(),
          processorTransactionId: paymentIntent.id,
          status: 'completed'
        };
      } else if (paymentIntent.status === 'requires_action') {
        throw new PaymentError('Payment requires additional authentication', 'stripe');
      } else {
        throw new PaymentError('Payment failed', 'stripe');
      }
    } catch (error) {
      logger.error('Stripe payment error:', error);
      
      if (error instanceof PaymentError || error instanceof ValidationError) {
        throw error;
      }
      
      throw new PaymentError('Stripe payment processing failed', 'stripe', error);
    }
  }

  /**
   * Process PayPal payment
   */
  async processPayPalPayment(amount, paymentData) {
    try {
      if (!this.paypal) {
        throw new PaymentError('PayPal is not configured');
      }

      const { orderId } = paymentData;

      if (!orderId) {
        throw new ValidationError('PayPal order ID is required');
      }

      // Capture the payment
      const captureResult = await this.paypal.orders.capture({
        id: orderId
      });

      if (captureResult.status === 'COMPLETED') {
        return {
          transactionId: this.generateTransactionId(),
          processorTransactionId: captureResult.id,
          status: 'completed'
        };
      } else {
        throw new PaymentError('PayPal payment capture failed', 'paypal');
      }
    } catch (error) {
      logger.error('PayPal payment error:', error);
      
      if (error instanceof PaymentError || error instanceof ValidationError) {
        throw error;
      }
      
      throw new PaymentError('PayPal payment processing failed', 'paypal', error);
    }
  }

  /**
   * Add credit to customer account via MagnusBilling
   */
  async addCredit(customerId, amount, transactionData = {}) {
    try {
      if (!customerId) {
        throw new ValidationError('Customer ID is required');
      }

      if (!amount || amount <= 0) {
        throw new ValidationError('Valid amount is required');
      }

      const creditData = {
        customerId,
        amount: parseFloat(amount),
        currency: 'USD',
        type: 'payment',
        description: `Credit purchase via ${transactionData.paymentMethod || 'payment'}`,
        ...transactionData,
        createdAt: new Date().toISOString()
      };

      // Add credit via MagnusBilling API
      const result = await this.mbClient.addCredit(customerId, amount, creditData);

      // Store transaction record
      await this.storeTransactionRecord(customerId, creditData);

      logger.info(`Credit added successfully: ${customerId}, ${amount}`);
      
      return result;
    } catch (error) {
      logger.error('Add credit error:', error);
      
      if (error instanceof ValidationError) {
        throw error;
      }
      
      throw new MagnusBillingError('Failed to add credit to account');
    }
  }

  /**
   * Get payment history for customer
   */
  async getPaymentHistory(customerId, pagination = {}) {
    try {
      if (!customerId) {
        throw new ValidationError('Customer ID is required');
      }

      const { page = 1, limit = 20, startDate, endDate } = pagination;
      
      const params = {
        customerId,
        page,
        limit,
        startDate,
        endDate
      };

      const cacheKey = `payment_history:${customerId}:${JSON.stringify(params)}`;
      
      // Try cache first
      try {
        const cached = await redisClient.get(cacheKey);
        if (cached) {
          const history = JSON.parse(cached);
          logger.debug(`Payment history retrieved from cache: ${customerId}`);
          return history;
        }
      } catch (cacheError) {
        logger.warn('Payment history cache retrieval error:', cacheError);
      }

      // Get from MagnusBilling API
      const historyData = await this.mbClient.getPaymentHistory(customerId, params);
      
      if (!historyData) {
        return {
          transactions: [],
          pagination: {
            page,
            limit,
            total: 0,
            totalPages: 0
          }
        };
      }

      // Normalize transaction data
      const transactions = (historyData.transactions || []).map(transaction => 
        this.normalizeTransactionData(transaction)
      );

      const result = {
        transactions,
        pagination: {
          page: parseInt(page),
          limit: parseInt(limit),
          total: historyData.total || transactions.length,
          totalPages: Math.ceil((historyData.total || transactions.length) / limit)
        }
      };

      // Cache the result
      try {
        await redisClient.set(cacheKey, JSON.stringify(result), 1800); // 30 minutes
      } catch (cacheError) {
        logger.warn('Payment history cache storage error:', cacheError);
      }

      logger.debug(`Payment history retrieved: ${customerId}`);
      return result;
    } catch (error) {
      logger.error('Get payment history error:', error);
      
      if (error instanceof ValidationError) {
        throw error;
      }
      
      throw new MagnusBillingError('Unable to retrieve payment history');
    }
  }

  /**
   * Generate invoice for customer
   */
  async generateInvoice(customerId, period) {
    try {
      if (!customerId) {
        throw new ValidationError('Customer ID is required');
      }

      if (!period || !period.startDate || !period.endDate) {
        throw new ValidationError('Valid period with startDate and endDate is required');
      }

      const cacheKey = `invoice:${customerId}:${period.startDate}:${period.endDate}`;
      
      // Try cache first
      try {
        const cached = await redisClient.get(cacheKey);
        if (cached) {
          const invoice = JSON.parse(cached);
          logger.debug(`Invoice retrieved from cache: ${customerId}`);
          return invoice;
        }
      } catch (cacheError) {
        logger.warn('Invoice cache retrieval error:', cacheError);
      }

      // Generate invoice via MagnusBilling API
      const invoiceData = await this.mbClient.generateInvoice(customerId, period);
      
      if (!invoiceData) {
        throw new NotFoundError('Unable to generate invoice for the specified period');
      }

      // Enhance invoice with additional calculations
      const invoice = this.enhanceInvoiceData(invoiceData);

      // Cache the invoice
      try {
        await redisClient.set(cacheKey, JSON.stringify(invoice), 3600); // 1 hour
      } catch (cacheError) {
        logger.warn('Invoice cache storage error:', cacheError);
      }

      logger.info(`Invoice generated: ${customerId}, ${period.startDate} to ${period.endDate}`);
      return invoice;
    } catch (error) {
      logger.error('Generate invoice error:', error);
      
      if (error instanceof ValidationError || error instanceof NotFoundError) {
        throw error;
      }
      
      throw new MagnusBillingError('Unable to generate invoice');
    }
  }

  /**
   * Calculate usage costs for call records
   */
  calculateUsageCosts(callRecords, ratePlans = []) {
    try {
      if (!Array.isArray(callRecords)) {
        throw new ValidationError('Call records must be an array');
      }

      let totalCost = 0;
      const costBreakdown = {
        local: 0,
        national: 0,
        international: 0,
        mobile: 0,
        premium: 0
      };

      const detailedCosts = callRecords.map(call => {
        const cost = this.calculateCallCost(call, ratePlans);
        totalCost += cost.amount;
        
        if (costBreakdown[cost.category] !== undefined) {
          costBreakdown[cost.category] += cost.amount;
        }

        return {
          callId: call.id,
          destination: call.destination,
          duration: call.duration,
          rate: cost.rate,
          amount: cost.amount,
          category: cost.category,
          startTime: call.startTime
        };
      });

      return {
        totalCost: parseFloat(totalCost.toFixed(4)),
        costBreakdown,
        detailedCosts,
        currency: 'USD',
        calculatedAt: new Date().toISOString()
      };
    } catch (error) {
      logger.error('Calculate usage costs error:', error);
      
      if (error instanceof ValidationError) {
        throw error;
      }
      
      throw new Error('Unable to calculate usage costs');
    }
  }

  /**
   * Get current rate plans
   */
  async getRatePlans(filters = {}) {
    try {
      const cacheKey = `rate_plans:${JSON.stringify(filters)}`;
      
      // Try cache first
      try {
        const cached = await redisClient.get(cacheKey);
        if (cached) {
          const ratePlans = JSON.parse(cached);
          logger.debug('Rate plans retrieved from cache');
          return ratePlans;
        }
      } catch (cacheError) {
        logger.warn('Rate plans cache retrieval error:', cacheError);
      }

      // Get from MagnusBilling API
      const ratePlansData = await this.mbClient.getRatePlans(filters);
      
      if (!ratePlansData) {
        return {
          ratePlans: [],
          total: 0
        };
      }

      // Normalize rate plans data
      const ratePlans = (ratePlansData.ratePlans || []).map(plan => 
        this.normalizeRatePlanData(plan)
      );

      const result = {
        ratePlans,
        total: ratePlansData.total || ratePlans.length,
        lastUpdated: new Date().toISOString()
      };

      // Cache rate plans
      try {
        await redisClient.set(cacheKey, JSON.stringify(result), 1800); // 30 minutes
      } catch (cacheError) {
        logger.warn('Rate plans cache storage error:', cacheError);
      }

      logger.debug('Rate plans retrieved');
      return result;
    } catch (error) {
      logger.error('Get rate plans error:', error);
      throw new MagnusBillingError('Unable to retrieve rate plans');
    }
  }

  // Helper methods
  generateTransactionId() {
    const timestamp = Date.now().toString(36);
    const random = Math.random().toString(36).substr(2, 5);
    return `txn_${timestamp}_${random}`.toUpperCase();
  }

  async storeTransactionRecord(customerId, transactionData) {
    try {
      const record = {
        ...transactionData,
        id: transactionData.transactionId || this.generateTransactionId(),
        customerId,
        storedAt: new Date().toISOString()
      };

      // Store in Redis for quick access
      await redisClient.set(
        `transaction:${record.id}`,
        JSON.stringify(record),
        86400 * 30 // 30 days
      );

      // Clear payment history cache
      const client = redisClient.getClient();
      if (client) {
        const keys = await client.keys(`payment_history:${customerId}:*`);
        await Promise.all(keys.map(key => redisClient.del(key)));
      }
    } catch (error) {
      logger.warn('Failed to store transaction record:', error);
    }
  }

  normalizeTransactionData(transaction) {
    return {
      id: transaction.id || transaction.transactionId,
      amount: parseFloat(transaction.amount || 0),
      currency: transaction.currency || 'USD',
      type: transaction.type || 'payment',
      status: transaction.status || 'completed',
      paymentMethod: transaction.paymentMethod || transaction.payment_method,
      description: transaction.description || '',
      createdAt: transaction.createdAt || transaction.created_at,
      processedAt: transaction.processedAt || transaction.processed_at
    };
  }

  enhanceInvoiceData(invoiceData) {
    const invoice = {
      id: invoiceData.id,
      customerId: invoiceData.customerId,
      period: invoiceData.period,
      items: invoiceData.items || [],
      subtotal: parseFloat(invoiceData.subtotal || 0),
      tax: parseFloat(invoiceData.tax || 0),
      total: parseFloat(invoiceData.total || 0),
      currency: invoiceData.currency || 'USD',
      status: invoiceData.status || 'generated',
      generatedAt: invoiceData.generatedAt || new Date().toISOString()
    };

    // Add summary statistics
    invoice.summary = {
      totalCalls: invoice.items.reduce((sum, item) => sum + (item.quantity || 0), 0),
      totalDuration: invoice.items.reduce((sum, item) => sum + (item.duration || 0), 0),
      averageCostPerCall: invoice.items.length > 0 ? 
        invoice.subtotal / invoice.items.reduce((sum, item) => sum + (item.quantity || 0), 0) : 0
    };

    return invoice;
  }

  calculateCallCost(call, ratePlans) {
    // Default cost calculation if no rate plans provided
    const defaultRates = {
      local: 0.01,
      national: 0.02,
      international: 0.05,
      mobile: 0.03,
      premium: 0.10
    };

    const category = this.categorizeCall(call);
    const rate = this.findApplicableRate(call, ratePlans) || defaultRates[category] || 0.02;
    const duration = Math.ceil((call.duration || 0) / 60); // Round up to next minute
    const amount = duration * rate;

    return {
      rate,
      amount: parseFloat(amount.toFixed(4)),
      category,
      duration
    };
  }

  categorizeCall(call) {
    const destination = call.destination || call.calledNumber || '';
    
    // Simple categorization logic - can be enhanced based on actual requirements
    if (destination.startsWith('+1')) {
      return 'national';
    } else if (destination.startsWith('+')) {
      return 'international';
    } else if (destination.length === 10) {
      return 'local';
    } else {
      return 'national';
    }
  }

  findApplicableRate(call, ratePlans) {
    if (!ratePlans || ratePlans.length === 0) {
      return null;
    }

    const destination = call.destination || call.calledNumber || '';
    
    // Find matching rate plan based on destination prefix
    for (const plan of ratePlans) {
      if (plan.rates) {
        for (const rate of plan.rates) {
          if (destination.startsWith(rate.prefix)) {
            return rate.rate;
          }
        }
      }
    }

    return null;
  }

  normalizeRatePlanData(plan) {
    return {
      id: plan.id,
      name: plan.name,
      description: plan.description,
      rates: plan.rates || [],
      currency: plan.currency || 'USD',
      effectiveDate: plan.effectiveDate || plan.effective_date,
      status: plan.status || 'active',
      createdAt: plan.createdAt || plan.created_at,
      updatedAt: plan.updatedAt || plan.updated_at
    };
  }
}

// Create singleton instance
let billingService = null;

const getBillingService = () => {
  if (!billingService) {
    billingService = new BillingService();
  }
  return billingService;
};

module.exports = {
  BillingService,
  getBillingService
};
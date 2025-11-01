const { getMBClient } = require('../utils/mbClient');
const redisClient = require('../utils/redis');
const logger = require('../utils/logger');
const { 
  NotFoundError, 
  ValidationError,
  MagnusBillingError 
} = require('../middleware/errorHandler');

class CustomerService {
  constructor() {
    this.mbClient = getMBClient();
  }

  /**
   * Get customer profile with caching
   */
  async getCustomerProfile(customerId) {
    try {
      if (!customerId) {
        throw new ValidationError('Customer ID is required');
      }

      const cacheKey = `customer_profile:${customerId}`;
      
      // Try to get from cache first
      try {
        const cached = await redisClient.get(cacheKey);
        if (cached) {
          const profile = JSON.parse(cached);
          logger.debug(`Customer profile retrieved from cache: ${customerId}`);
          return profile;
        }
      } catch (cacheError) {
        logger.warn('Cache retrieval error:', cacheError);
      }

      // Get from MagnusBilling API
      const customer = await this.mbClient.getCustomer(customerId);
      
      if (!customer) {
        throw new NotFoundError('Customer not found');
      }

      // Normalize customer data
      const profile = this.normalizeCustomerData(customer);

      // Cache the profile
      try {
        await redisClient.set(cacheKey, JSON.stringify(profile), 1800); // 30 minutes
      } catch (cacheError) {
        logger.warn('Cache storage error:', cacheError);
      }

      logger.info(`Customer profile retrieved: ${customerId}`);
      return profile;
    } catch (error) {
      logger.error('Get customer profile error:', error);
      
      if (error instanceof NotFoundError || error instanceof ValidationError) {
        throw error;
      }
      
      throw new MagnusBillingError('Unable to retrieve customer profile');
    }
  }

  /**
   * Update customer profile
   */
  async updateCustomerProfile(customerId, updateData) {
    try {
      if (!customerId) {
        throw new ValidationError('Customer ID is required');
      }

      // Validate update data
      const allowedFields = [
        'firstName', 'lastName', 'phone', 'company', 'address',
        'timezone', 'language', 'currency', 'notifications'
      ];

      const sanitizedData = {};
      for (const [key, value] of Object.entries(updateData)) {
        if (allowedFields.includes(key) && value !== undefined) {
          sanitizedData[key] = value;
        }
      }

      if (Object.keys(sanitizedData).length === 0) {
        throw new ValidationError('No valid fields to update');
      }

      // Add update timestamp
      sanitizedData.updatedAt = new Date().toISOString();

      // Update via MagnusBilling API
      const result = await this.mbClient.updateCustomer(customerId, sanitizedData);

      // Clear cache
      await this.clearCustomerCache(customerId);

      logger.info(`Customer profile updated: ${customerId}`);
      
      return {
        success: true,
        message: 'Profile updated successfully',
        updatedFields: Object.keys(sanitizedData)
      };
    } catch (error) {
      logger.error('Update customer profile error:', error);
      
      if (error instanceof ValidationError) {
        throw error;
      }
      
      throw new MagnusBillingError('Unable to update customer profile');
    }
  }

  /**
   * Get current account balance
   */
  async getAccountBalance(customerId) {
    try {
      if (!customerId) {
        throw new ValidationError('Customer ID is required');
      }

      const cacheKey = `balance:${customerId}`;
      
      // Try cache first (short TTL for balance)
      try {
        const cached = await redisClient.get(cacheKey);
        if (cached) {
          const balance = JSON.parse(cached);
          logger.debug(`Balance retrieved from cache: ${customerId}`);
          return balance;
        }
      } catch (cacheError) {
        logger.warn('Balance cache retrieval error:', cacheError);
      }

      // Get from MagnusBilling API
      const balanceData = await this.mbClient.getCustomerBalance(customerId);
      
      if (!balanceData) {
        throw new NotFoundError('Balance information not found');
      }

      const balance = {
        current: parseFloat(balanceData.balance || 0),
        currency: balanceData.currency || 'USD',
        creditLimit: parseFloat(balanceData.creditLimit || 0),
        lastUpdated: new Date().toISOString(),
        status: balanceData.status || 'active'
      };

      // Cache balance for short time
      try {
        await redisClient.set(cacheKey, JSON.stringify(balance), 300); // 5 minutes
      } catch (cacheError) {
        logger.warn('Balance cache storage error:', cacheError);
      }

      logger.debug(`Account balance retrieved: ${customerId}`);
      return balance;
    } catch (error) {
      logger.error('Get account balance error:', error);
      
      if (error instanceof ValidationError || error instanceof NotFoundError) {
        throw error;
      }
      
      throw new MagnusBillingError('Unable to retrieve account balance');
    }
  }

  /**
   * Get usage statistics for a date range
   */
  async getUsageStatistics(customerId, dateRange = {}) {
    try {
      if (!customerId) {
        throw new ValidationError('Customer ID is required');
      }

      const { startDate, endDate } = dateRange;
      const now = new Date();
      const defaultStartDate = new Date(now.getFullYear(), now.getMonth(), 1); // Start of current month
      
      const params = {
        customerId,
        startDate: startDate || defaultStartDate.toISOString(),
        endDate: endDate || now.toISOString()
      };

      const cacheKey = `usage_stats:${customerId}:${params.startDate}:${params.endDate}`;
      
      // Try cache first
      try {
        const cached = await redisClient.get(cacheKey);
        if (cached) {
          const stats = JSON.parse(cached);
          logger.debug(`Usage statistics retrieved from cache: ${customerId}`);
          return stats;
        }
      } catch (cacheError) {
        logger.warn('Usage stats cache retrieval error:', cacheError);
      }

      // Get call statistics from MagnusBilling
      const callStats = await this.mbClient.getCallStatistics(customerId, params);
      
      // Calculate usage statistics
      const statistics = this.calculateUsageStatistics(callStats);

      // Cache the statistics
      try {
        await redisClient.set(cacheKey, JSON.stringify(statistics), 1800); // 30 minutes
      } catch (cacheError) {
        logger.warn('Usage stats cache storage error:', cacheError);
      }

      logger.info(`Usage statistics calculated: ${customerId}`);
      return statistics;
    } catch (error) {
      logger.error('Get usage statistics error:', error);
      
      if (error instanceof ValidationError) {
        throw error;
      }
      
      throw new MagnusBillingError('Unable to retrieve usage statistics');
    }
  }

  /**
   * Get notification preferences
   */
  async getNotificationPreferences(customerId) {
    try {
      if (!customerId) {
        throw new ValidationError('Customer ID is required');
      }

      const cacheKey = `notification_prefs:${customerId}`;
      
      // Try cache first
      try {
        const cached = await redisClient.get(cacheKey);
        if (cached) {
          const prefs = JSON.parse(cached);
          logger.debug(`Notification preferences retrieved from cache: ${customerId}`);
          return prefs;
        }
      } catch (cacheError) {
        logger.warn('Notification prefs cache retrieval error:', cacheError);
      }

      // Get customer profile to extract notification settings
      const customer = await this.mbClient.getCustomer(customerId);
      
      if (!customer) {
        throw new NotFoundError('Customer not found');
      }

      // Extract or set default notification preferences
      const preferences = {
        email: {
          lowBalance: customer.notifications?.email?.lowBalance ?? true,
          paymentConfirmation: customer.notifications?.email?.paymentConfirmation ?? true,
          securityAlerts: customer.notifications?.email?.securityAlerts ?? true,
          systemUpdates: customer.notifications?.email?.systemUpdates ?? false,
          marketing: customer.notifications?.email?.marketing ?? false
        },
        sms: {
          lowBalance: customer.notifications?.sms?.lowBalance ?? false,
          paymentConfirmation: customer.notifications?.sms?.paymentConfirmation ?? false,
          securityAlerts: customer.notifications?.sms?.securityAlerts ?? true
        },
        inApp: {
          lowBalance: customer.notifications?.inApp?.lowBalance ?? true,
          paymentConfirmation: customer.notifications?.inApp?.paymentConfirmation ?? true,
          securityAlerts: customer.notifications?.inApp?.securityAlerts ?? true,
          systemUpdates: customer.notifications?.inApp?.systemUpdates ?? true
        },
        thresholds: {
          lowBalanceAmount: customer.notifications?.thresholds?.lowBalanceAmount ?? 10.00,
          currency: customer.currency || 'USD'
        }
      };

      // Cache preferences
      try {
        await redisClient.set(cacheKey, JSON.stringify(preferences), 3600); // 1 hour
      } catch (cacheError) {
        logger.warn('Notification prefs cache storage error:', cacheError);
      }

      logger.debug(`Notification preferences retrieved: ${customerId}`);
      return preferences;
    } catch (error) {
      logger.error('Get notification preferences error:', error);
      
      if (error instanceof ValidationError || error instanceof NotFoundError) {
        throw error;
      }
      
      throw new MagnusBillingError('Unable to retrieve notification preferences');
    }
  }

  /**
   * Update notification preferences
   */
  async updateNotificationPreferences(customerId, preferences) {
    try {
      if (!customerId) {
        throw new ValidationError('Customer ID is required');
      }

      if (!preferences || typeof preferences !== 'object') {
        throw new ValidationError('Valid preferences object is required');
      }

      // Get current customer data
      const customer = await this.mbClient.getCustomer(customerId);
      
      if (!customer) {
        throw new NotFoundError('Customer not found');
      }

      // Merge with existing notifications
      const updatedNotifications = {
        ...customer.notifications,
        ...preferences,
        updatedAt: new Date().toISOString()
      };

      // Update via MagnusBilling API
      await this.mbClient.updateCustomer(customerId, {
        notifications: updatedNotifications
      });

      // Clear cache
      await redisClient.del(`notification_prefs:${customerId}`);
      await this.clearCustomerCache(customerId);

      logger.info(`Notification preferences updated: ${customerId}`);
      
      return {
        success: true,
        message: 'Notification preferences updated successfully'
      };
    } catch (error) {
      logger.error('Update notification preferences error:', error);
      
      if (error instanceof ValidationError || error instanceof NotFoundError) {
        throw error;
      }
      
      throw new MagnusBillingError('Unable to update notification preferences');
    }
  }

  /**
   * Get customer activity summary
   */
  async getActivitySummary(customerId, days = 30) {
    try {
      if (!customerId) {
        throw new ValidationError('Customer ID is required');
      }

      const endDate = new Date();
      const startDate = new Date(endDate.getTime() - (days * 24 * 60 * 60 * 1000));

      const cacheKey = `activity_summary:${customerId}:${days}`;
      
      // Try cache first
      try {
        const cached = await redisClient.get(cacheKey);
        if (cached) {
          const summary = JSON.parse(cached);
          logger.debug(`Activity summary retrieved from cache: ${customerId}`);
          return summary;
        }
      } catch (cacheError) {
        logger.warn('Activity summary cache retrieval error:', cacheError);
      }

      // Get recent calls and usage data
      const [callHistory, usageStats] = await Promise.all([
        this.mbClient.getCallHistory(customerId, {
          startDate: startDate.toISOString(),
          endDate: endDate.toISOString(),
          limit: 100
        }),
        this.getUsageStatistics(customerId, {
          startDate: startDate.toISOString(),
          endDate: endDate.toISOString()
        })
      ]);

      const summary = {
        period: {
          days,
          startDate: startDate.toISOString(),
          endDate: endDate.toISOString()
        },
        calls: {
          total: callHistory?.calls?.length || 0,
          successful: callHistory?.calls?.filter(call => call.status === 'completed')?.length || 0,
          totalDuration: callHistory?.calls?.reduce((sum, call) => sum + (call.duration || 0), 0) || 0,
          totalCost: callHistory?.calls?.reduce((sum, call) => sum + (call.cost || 0), 0) || 0
        },
        usage: usageStats,
        lastActivity: callHistory?.calls?.[0]?.startTime || null,
        generatedAt: new Date().toISOString()
      };

      // Cache summary
      try {
        await redisClient.set(cacheKey, JSON.stringify(summary), 1800); // 30 minutes
      } catch (cacheError) {
        logger.warn('Activity summary cache storage error:', cacheError);
      }

      logger.info(`Activity summary generated: ${customerId}`);
      return summary;
    } catch (error) {
      logger.error('Get activity summary error:', error);
      
      if (error instanceof ValidationError) {
        throw error;
      }
      
      throw new MagnusBillingError('Unable to retrieve activity summary');
    }
  }

  // Helper methods
  normalizeCustomerData(customer) {
    return {
      id: customer.id || customer.customerId,
      username: customer.username,
      email: customer.email,
      firstName: customer.firstName || customer.first_name || '',
      lastName: customer.lastName || customer.last_name || '',
      phone: customer.phone || '',
      company: customer.company || '',
      address: customer.address || {},
      timezone: customer.timezone || 'UTC',
      language: customer.language || 'en',
      currency: customer.currency || 'USD',
      status: customer.status || 'active',
      createdAt: customer.createdAt || customer.created_at,
      updatedAt: customer.updatedAt || customer.updated_at,
      lastLogin: customer.lastLogin || customer.last_login
    };
  }

  calculateUsageStatistics(callStats) {
    if (!callStats || !callStats.calls) {
      return {
        totalCalls: 0,
        totalDuration: 0,
        totalCost: 0,
        averageCallDuration: 0,
        averageCostPerCall: 0,
        callsByType: {},
        callsByDestination: {},
        dailyUsage: []
      };
    }

    const calls = callStats.calls;
    const totalCalls = calls.length;
    const totalDuration = calls.reduce((sum, call) => sum + (call.duration || 0), 0);
    const totalCost = calls.reduce((sum, call) => sum + (call.cost || 0), 0);

    // Group by call type
    const callsByType = calls.reduce((acc, call) => {
      const type = call.callType || 'unknown';
      acc[type] = (acc[type] || 0) + 1;
      return acc;
    }, {});

    // Group by destination
    const callsByDestination = calls.reduce((acc, call) => {
      const destination = call.destination || 'unknown';
      acc[destination] = (acc[destination] || 0) + 1;
      return acc;
    }, {});

    // Daily usage breakdown
    const dailyUsage = this.calculateDailyUsage(calls);

    return {
      totalCalls,
      totalDuration,
      totalCost,
      averageCallDuration: totalCalls > 0 ? Math.round(totalDuration / totalCalls) : 0,
      averageCostPerCall: totalCalls > 0 ? parseFloat((totalCost / totalCalls).toFixed(4)) : 0,
      callsByType,
      callsByDestination,
      dailyUsage
    };
  }

  calculateDailyUsage(calls) {
    const dailyStats = {};
    
    calls.forEach(call => {
      const date = new Date(call.startTime).toISOString().split('T')[0];
      
      if (!dailyStats[date]) {
        dailyStats[date] = {
          date,
          calls: 0,
          duration: 0,
          cost: 0
        };
      }
      
      dailyStats[date].calls += 1;
      dailyStats[date].duration += call.duration || 0;
      dailyStats[date].cost += call.cost || 0;
    });

    return Object.values(dailyStats).sort((a, b) => a.date.localeCompare(b.date));
  }

  async clearCustomerCache(customerId) {
    try {
      const keys = [
        `customer_profile:${customerId}`,
        `balance:${customerId}`,
        `notification_prefs:${customerId}`
      ];

      // Clear usage stats and activity summary caches (pattern-based)
      const client = redisClient.getClient();
      if (client) {
        const usageKeys = await client.keys(`usage_stats:${customerId}:*`);
        const activityKeys = await client.keys(`activity_summary:${customerId}:*`);
        keys.push(...usageKeys, ...activityKeys);
      }

      await Promise.all(keys.map(key => redisClient.del(key)));
      
      logger.debug(`Customer cache cleared: ${customerId}`);
    } catch (error) {
      logger.warn('Failed to clear customer cache:', error);
    }
  }
}

// Create singleton instance
let customerService = null;

const getCustomerService = () => {
  if (!customerService) {
    customerService = new CustomerService();
  }
  return customerService;
};

module.exports = {
  CustomerService,
  getCustomerService
};
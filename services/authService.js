const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { getMBClient } = require('../utils/mbClient');
const redisClient = require('../utils/redis');
const logger = require('../utils/logger');
const config = require('../config/environment');
const { 
  AuthenticationError, 
  AuthorizationError, 
  ValidationError,
  MagnusBillingError 
} = require('../middleware/errorHandler');

class AuthService {
  constructor() {
    this.mbClient = getMBClient();
    this.tokenBlacklist = new Set();
  }

  /**
   * Authenticate user against MagnusBilling API
   */
  async authenticateUser(credentials) {
    try {
      const { email, username, password } = credentials;
      
      if (!password) {
        throw new ValidationError('Password is required');
      }

      if (!email && !username) {
        throw new ValidationError('Email or username is required');
      }

      // Attempt login with MagnusBilling
      const loginData = email ? { email, password } : { username, password };
      const authResult = await this.mbClient.login(loginData);

      if (!authResult || !authResult.token) {
        throw new AuthenticationError('Invalid credentials');
      }

      // Get user profile
      const profile = await this.mbClient.getProfile(authResult.token);
      
      if (!profile) {
        throw new AuthenticationError('Unable to retrieve user profile');
      }

      // Create session data
      const sessionData = {
        user: {
          id: profile.id || profile.user_id || profile.customerId,
          email: profile.email || email,
          username: profile.username || username,
          firstName: profile.firstName || profile.first_name,
          lastName: profile.lastName || profile.last_name,
          phone: profile.phone,
          company: profile.company
        },
        role: this.normalizeRole(profile.role || profile.user_type || profile.group || 'user'),
        mbToken: authResult.token,
        loginTime: new Date().toISOString(),
        lastActivity: new Date().toISOString()
      };

      // Cache user profile
      await this.cacheUserProfile(sessionData.user.id, profile);

      logger.info(`User authenticated successfully: ${sessionData.user.email}`);
      
      return sessionData;
    } catch (error) {
      logger.error('Authentication failed:', error);
      
      if (error instanceof AuthenticationError || error instanceof ValidationError) {
        throw error;
      }
      
      throw new AuthenticationError('Authentication failed');
    }
  }

  /**
   * Create new customer account via MagnusBilling
   */
  async createCustomerAccount(userData) {
    try {
      const {
        username,
        email,
        password,
        firstName,
        lastName,
        phone,
        company,
        address
      } = userData;

      // Hash password for local storage if needed
      const hashedPassword = await bcrypt.hash(password, config.security.bcryptRounds);

      // Prepare data for MagnusBilling
      const customerData = {
        username,
        email,
        password, // Send plain password to MagnusBilling
        firstName: firstName || '',
        lastName: lastName || '',
        phone: phone || '',
        company: company || '',
        address: address || {},
        role: 'user',
        status: 'active',
        createdAt: new Date().toISOString()
      };

      // Create customer in MagnusBilling
      const result = await this.mbClient.createCustomer(customerData);
      
      if (!result || !result.id) {
        throw new MagnusBillingError('Failed to create customer account');
      }

      // Store hashed password locally if needed for backup auth
      await this.storeLocalCredentials(result.id, {
        email,
        username,
        hashedPassword,
        createdAt: new Date().toISOString()
      });

      logger.info(`Customer account created: ${email}`);
      
      return {
        id: result.id,
        email,
        username,
        message: 'Account created successfully'
      };
    } catch (error) {
      logger.error('Customer account creation failed:', error);
      
      if (error instanceof ValidationError || error instanceof MagnusBillingError) {
        throw error;
      }
      
      throw new MagnusBillingError('Failed to create customer account');
    }
  }

  /**
   * Refresh authentication token
   */
  async refreshToken(currentToken) {
    try {
      if (!currentToken) {
        throw new AuthenticationError('Token is required');
      }

      // Check if token is blacklisted
      if (this.tokenBlacklist.has(currentToken)) {
        throw new AuthenticationError('Token has been revoked');
      }

      // Try to refresh with MagnusBilling
      const refreshResult = await this.mbClient.refreshToken(currentToken);
      
      if (!refreshResult || !refreshResult.token) {
        throw new AuthenticationError('Unable to refresh token');
      }

      // Blacklist old token
      this.tokenBlacklist.add(currentToken);
      
      // Clean up old blacklisted tokens periodically
      if (this.tokenBlacklist.size > 1000) {
        this.tokenBlacklist.clear();
      }

      logger.info('Token refreshed successfully');
      
      return {
        token: refreshResult.token,
        expiresAt: refreshResult.expiresAt || new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
      };
    } catch (error) {
      logger.error('Token refresh failed:', error);
      throw new AuthenticationError('Unable to refresh token');
    }
  }

  /**
   * Validate active session
   */
  async validateSession(sessionId, sessionData) {
    try {
      if (!sessionData || !sessionData.user || !sessionData.mbToken) {
        return false;
      }

      // Check token blacklist
      if (this.tokenBlacklist.has(sessionData.mbToken)) {
        return false;
      }

      // Check session expiry
      const lastActivity = new Date(sessionData.lastActivity);
      const now = new Date();
      const sessionAge = now - lastActivity;
      
      if (sessionAge > config.session.maxAge) {
        return false;
      }

      // Validate token with MagnusBilling periodically
      const shouldValidateToken = sessionAge > 30 * 60 * 1000; // 30 minutes
      
      if (shouldValidateToken) {
        try {
          await this.mbClient.getProfile(sessionData.mbToken);
        } catch (error) {
          logger.warn('Token validation failed:', error);
          return false;
        }
      }

      // Update last activity
      sessionData.lastActivity = now.toISOString();
      
      return true;
    } catch (error) {
      logger.error('Session validation error:', error);
      return false;
    }
  }

  /**
   * Logout and cleanup session
   */
  async logout(sessionId, sessionData) {
    try {
      if (sessionData && sessionData.mbToken) {
        // Blacklist the token
        this.tokenBlacklist.add(sessionData.mbToken);
        
        // Clear cached user data
        if (sessionData.user && sessionData.user.id) {
          await this.clearUserCache(sessionData.user.id);
        }
      }

      logger.info(`User logged out: ${sessionData?.user?.email || 'unknown'}`);
      
      return { success: true, message: 'Logged out successfully' };
    } catch (error) {
      logger.error('Logout error:', error);
      return { success: false, message: 'Logout completed with errors' };
    }
  }

  /**
   * Check user permissions for role-based access
   */
  hasPermission(userRole, requiredRoles) {
    if (!userRole || !requiredRoles) {
      return false;
    }

    const normalizedUserRole = this.normalizeRole(userRole);
    const normalizedRequiredRoles = requiredRoles.map(role => this.normalizeRole(role));
    
    // Define role hierarchy
    const roleHierarchy = {
      'root': 5,
      'admin': 4,
      'manager': 3,
      'operator': 2,
      'user': 1,
      'guest': 0
    };

    const userLevel = roleHierarchy[normalizedUserRole] || 0;
    const requiredLevel = Math.min(...normalizedRequiredRoles.map(role => roleHierarchy[role] || 0));
    
    return userLevel >= requiredLevel;
  }

  /**
   * Generate JWT token for API access
   */
  generateJWT(userData, expiresIn = config.security.jwtExpiry) {
    try {
      const payload = {
        id: userData.id,
        email: userData.email,
        role: userData.role,
        iat: Math.floor(Date.now() / 1000)
      };

      return jwt.sign(payload, config.security.jwtSecret, { expiresIn });
    } catch (error) {
      logger.error('JWT generation error:', error);
      throw new Error('Unable to generate access token');
    }
  }

  /**
   * Verify JWT token
   */
  verifyJWT(token) {
    try {
      return jwt.verify(token, config.security.jwtSecret);
    } catch (error) {
      if (error.name === 'TokenExpiredError') {
        throw new AuthenticationError('Token expired');
      }
      if (error.name === 'JsonWebTokenError') {
        throw new AuthenticationError('Invalid token');
      }
      throw new AuthenticationError('Token verification failed');
    }
  }

  /**
   * Password reset functionality
   */
  async initiatePasswordReset(email) {
    try {
      // Generate reset token
      const resetToken = this.generateResetToken();
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour
      
      // Store reset token
      await redisClient.set(
        `password_reset:${resetToken}`,
        JSON.stringify({ email, expiresAt: expiresAt.toISOString() }),
        3600 // 1 hour TTL
      );

      logger.info(`Password reset initiated for: ${email}`);
      
      return {
        resetToken,
        expiresAt: expiresAt.toISOString(),
        message: 'Password reset token generated'
      };
    } catch (error) {
      logger.error('Password reset initiation error:', error);
      throw new Error('Unable to initiate password reset');
    }
  }

  /**
   * Verify password reset token
   */
  async verifyPasswordResetToken(resetToken) {
    try {
      const tokenData = await redisClient.get(`password_reset:${resetToken}`);
      
      if (!tokenData) {
        throw new AuthenticationError('Invalid or expired reset token');
      }

      const { email, expiresAt } = JSON.parse(tokenData);
      
      if (new Date() > new Date(expiresAt)) {
        await redisClient.del(`password_reset:${resetToken}`);
        throw new AuthenticationError('Reset token has expired');
      }

      return { email, valid: true };
    } catch (error) {
      if (error instanceof AuthenticationError) {
        throw error;
      }
      logger.error('Password reset token verification error:', error);
      throw new AuthenticationError('Unable to verify reset token');
    }
  }

  // Helper methods
  normalizeRole(role) {
    return String(role || 'user').toLowerCase();
  }

  generateResetToken() {
    return require('crypto').randomBytes(32).toString('hex');
  }

  async cacheUserProfile(userId, profile) {
    try {
      await redisClient.set(
        `user_profile:${userId}`,
        JSON.stringify(profile),
        1800 // 30 minutes
      );
    } catch (error) {
      logger.warn('Failed to cache user profile:', error);
    }
  }

  async clearUserCache(userId) {
    try {
      await redisClient.del(`user_profile:${userId}`);
    } catch (error) {
      logger.warn('Failed to clear user cache:', error);
    }
  }

  async storeLocalCredentials(userId, credentials) {
    try {
      await redisClient.set(
        `local_creds:${userId}`,
        JSON.stringify(credentials),
        86400 * 30 // 30 days
      );
    } catch (error) {
      logger.warn('Failed to store local credentials:', error);
    }
  }
}

// Create singleton instance
let authService = null;

const getAuthService = () => {
  if (!authService) {
    authService = new AuthService();
  }
  return authService;
};

module.exports = {
  AuthService,
  getAuthService
};
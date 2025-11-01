const path = require('path');

// Load environment variables
require('dotenv').config();

const config = {
  // Server configuration
  port: process.env.PORT || 3000,
  nodeEnv: process.env.NODE_ENV || 'development',
  
  // Session configuration
  session: {
    secret: process.env.SESSION_SECRET || 'dev-secret-change-me',
    name: process.env.SESSION_NAME || 'voicelink.sid',
    maxAge: parseInt(process.env.SESSION_MAX_AGE) || 24 * 60 * 60 * 1000, // 24 hours
    secure: process.env.NODE_ENV === 'production',
    httpOnly: true,
    sameSite: 'strict'
  },

  // Redis configuration
  redis: {
    url: process.env.REDIS_URL || 'redis://localhost:6379',
    prefix: process.env.REDIS_PREFIX || 'voicelink:',
    ttl: parseInt(process.env.REDIS_TTL) || 3600 // 1 hour default
  },

  // MagnusBilling API configuration
  magnusBilling: {
    baseURL: process.env.MB_API_BASE_URL,
    apiKey: process.env.MB_API_KEY || process.env.MB_API_TOKEN,
    apiSecret: process.env.MB_API_SECRET,
    timeout: parseInt(process.env.MB_API_TIMEOUT) || 15000,
    retryAttempts: parseInt(process.env.MB_API_RETRY_ATTEMPTS) || 3,
    retryDelay: parseInt(process.env.MB_API_RETRY_DELAY) || 1000
  },

  // Email configuration
  email: {
    smtp: {
      host: process.env.SMTP_HOST,
      port: parseInt(process.env.SMTP_PORT) || 587,
      secure: process.env.SMTP_SECURE === 'true',
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS
      }
    },
    from: process.env.SMTP_FROM || `VoIP Service <${process.env.SMTP_USER}>`,
    contactTo: process.env.CONTACT_TO_EMAIL
  },

  // Payment processors
  payments: {
    stripe: {
      publishableKey: process.env.STRIPE_PUBLISHABLE_KEY,
      secretKey: process.env.STRIPE_SECRET_KEY,
      webhookSecret: process.env.STRIPE_WEBHOOK_SECRET
    },
    paypal: {
      clientId: process.env.PAYPAL_CLIENT_ID,
      clientSecret: process.env.PAYPAL_CLIENT_SECRET,
      environment: process.env.PAYPAL_ENVIRONMENT || 'sandbox' // sandbox or live
    }
  },

  // Security configuration
  security: {
    bcryptRounds: parseInt(process.env.BCRYPT_ROUNDS) || 12,
    jwtSecret: process.env.JWT_SECRET || 'jwt-secret-change-me',
    jwtExpiry: process.env.JWT_EXPIRY || '24h',
    rateLimitWindow: parseInt(process.env.RATE_LIMIT_WINDOW) || 15 * 60 * 1000, // 15 minutes
    rateLimitMax: parseInt(process.env.RATE_LIMIT_MAX) || 100 // requests per window
  },

  // Logging configuration
  logging: {
    level: process.env.LOG_LEVEL || 'info',
    directory: process.env.LOG_DIRECTORY || path.join(__dirname, '../logs')
  },

  // Application URLs
  urls: {
    mbPortal: process.env.MB_PORTAL_URL || '#',
    baseUrl: process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`
  }
};

// Validation
const requiredEnvVars = [
  'MB_API_BASE_URL',
  'SMTP_HOST',
  'SMTP_USER',
  'SMTP_PASS',
  'CONTACT_TO_EMAIL'
];

const missingVars = requiredEnvVars.filter(varName => !process.env[varName]);
if (missingVars.length > 0 && process.env.NODE_ENV === 'production') {
  console.error('Missing required environment variables:', missingVars.join(', '));
  process.exit(1);
}

module.exports = config;
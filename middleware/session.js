const session = require('express-session');
const RedisStore = require('connect-redis').default;
const redisClient = require('../utils/redis');
const config = require('../config/environment');
const logger = require('../utils/logger');

// Create Redis store
let store;

const createSessionStore = async () => {
  try {
    // Connect to Redis if not already connected
    if (!redisClient.isReady()) {
      await redisClient.connect();
    }
    
    store = new RedisStore({
      client: redisClient.getClient(),
      prefix: config.redis.prefix + 'sess:',
      ttl: config.session.maxAge / 1000 // Convert to seconds
    });
    
    logger.info('Redis session store created successfully');
    return store;
  } catch (error) {
    logger.error('Failed to create Redis session store:', error);
    // Fallback to memory store in development
    if (config.nodeEnv === 'development') {
      logger.warn('Falling back to memory store for sessions');
      return undefined; // Use default memory store
    }
    throw error;
  }
};

// Session configuration
const sessionConfig = {
  store: store,
  secret: config.session.secret,
  name: config.session.name,
  resave: false,
  saveUninitialized: false,
  rolling: true, // Reset expiry on activity
  cookie: {
    secure: config.session.secure,
    httpOnly: config.session.httpOnly,
    maxAge: config.session.maxAge,
    sameSite: config.session.sameSite
  }
};

// Create session middleware
const createSessionMiddleware = async () => {
  try {
    const sessionStore = await createSessionStore();
    if (sessionStore) {
      sessionConfig.store = sessionStore;
    }
    
    return session(sessionConfig);
  } catch (error) {
    logger.error('Failed to create session middleware:', error);
    // Return basic session middleware without Redis store
    return session({
      ...sessionConfig,
      store: undefined // Use memory store
    });
  }
};

// Session validation middleware
const validateSession = (req, res, next) => {
  if (req.session && req.session.user) {
    // Check if session is expired
    const now = Date.now();
    const sessionAge = now - (req.session.lastAccess || now);
    
    if (sessionAge > config.session.maxAge) {
      req.session.destroy((err) => {
        if (err) {
          logger.error('Session destruction error:', err);
        }
        return res.redirect('/login');
      });
      return;
    }
    
    // Update last access time
    req.session.lastAccess = now;
  }
  
  next();
};

// Require authentication middleware
const requireAuth = (req, res, next) => {
  if (!req.session || !req.session.user || !req.session.mbToken) {
    if (req.xhr || req.headers.accept?.includes('application/json')) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    return res.redirect('/login');
  }
  next();
};

// Require specific role middleware
const requireRole = (...roles) => {
  return (req, res, next) => {
    if (!req.session || !req.session.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    
    const userRole = req.session.role;
    const allowedRoles = roles.map(role => String(role).toLowerCase());
    
    if (!userRole || !allowedRoles.includes(String(userRole).toLowerCase())) {
      if (req.xhr || req.headers.accept?.includes('application/json')) {
        return res.status(403).json({ error: 'Insufficient permissions' });
      }
      return res.status(403).render('pages/forbidden');
    }
    
    next();
  };
};

module.exports = {
  createSessionMiddleware,
  validateSession,
  requireAuth,
  requireRole
};
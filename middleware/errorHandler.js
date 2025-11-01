const logger = require('../utils/logger');
const config = require('../config/environment');

// Custom error classes
class AppError extends Error {
  constructor(message, statusCode, type = 'APPLICATION_ERROR', code = null) {
    super(message);
    this.statusCode = statusCode;
    this.type = type;
    this.code = code;
    this.isOperational = true;
    
    Error.captureStackTrace(this, this.constructor);
  }
}

class ValidationError extends AppError {
  constructor(message, details = null) {
    super(message, 400, 'VALIDATION_ERROR', 'INVALID_INPUT');
    this.details = details;
  }
}

class AuthenticationError extends AppError {
  constructor(message = 'Authentication required') {
    super(message, 401, 'AUTHENTICATION_ERROR', 'AUTH_REQUIRED');
  }
}

class AuthorizationError extends AppError {
  constructor(message = 'Insufficient permissions') {
    super(message, 403, 'AUTHORIZATION_ERROR', 'INSUFFICIENT_PERMISSIONS');
  }
}

class NotFoundError extends AppError {
  constructor(message = 'Resource not found') {
    super(message, 404, 'NOT_FOUND_ERROR', 'RESOURCE_NOT_FOUND');
  }
}

class MagnusBillingError extends AppError {
  constructor(message, originalError = null, statusCode = 502) {
    super(message, statusCode, 'MAGNUSBILLING_ERROR', 'MB_API_ERROR');
    this.originalError = originalError;
  }
}

class PaymentError extends AppError {
  constructor(message, paymentProvider = null, originalError = null) {
    super(message, 402, 'PAYMENT_ERROR', 'PAYMENT_FAILED');
    this.paymentProvider = paymentProvider;
    this.originalError = originalError;
  }
}

class RateLimitError extends AppError {
  constructor(message = 'Rate limit exceeded', retryAfter = null) {
    super(message, 429, 'RATE_LIMIT_ERROR', 'RATE_LIMIT_EXCEEDED');
    this.retryAfter = retryAfter;
  }
}

// Error classification helper
const classifyError = (error) => {
  // Already classified
  if (error.isOperational) {
    return error;
  }

  // Axios/HTTP errors
  if (error.response) {
    const status = error.response.status;
    const message = error.response.data?.message || error.message;
    
    if (status === 401) {
      return new AuthenticationError(message);
    }
    if (status === 403) {
      return new AuthorizationError(message);
    }
    if (status === 404) {
      return new NotFoundError(message);
    }
    if (status === 429) {
      const retryAfter = error.response.headers['retry-after'];
      return new RateLimitError(message, retryAfter);
    }
    if (status >= 500) {
      return new MagnusBillingError(message, error, status);
    }
    
    return new AppError(message, status, 'HTTP_ERROR', 'HTTP_REQUEST_FAILED');
  }

  // Network errors
  if (error.code === 'ECONNREFUSED' || error.code === 'ENOTFOUND') {
    return new MagnusBillingError('MagnusBilling API is unavailable', error, 503);
  }

  // Timeout errors
  if (error.code === 'ECONNABORTED') {
    return new MagnusBillingError('Request timeout', error, 504);
  }

  // Validation errors (Joi, express-validator)
  if (error.name === 'ValidationError' || error.details) {
    return new ValidationError(error.message, error.details);
  }

  // JWT errors
  if (error.name === 'JsonWebTokenError') {
    return new AuthenticationError('Invalid token');
  }
  if (error.name === 'TokenExpiredError') {
    return new AuthenticationError('Token expired');
  }

  // MongoDB/Database errors
  if (error.name === 'MongoError' || error.name === 'CastError') {
    return new AppError('Database error', 500, 'DATABASE_ERROR', 'DB_OPERATION_FAILED');
  }

  // Default to internal server error
  return new AppError(
    config.nodeEnv === 'production' ? 'Internal server error' : error.message,
    500,
    'SYSTEM_ERROR',
    'INTERNAL_ERROR'
  );
};

// Fallback response helper
const getFallbackResponse = (error, req) => {
  const fallbackData = {
    balance: null,
    calls: [],
    sipAccounts: [],
    dids: [],
    ratePlans: [],
    statistics: null
  };

  // Determine what fallback data to provide based on the request
  const path = req.path;
  
  if (path.includes('/balance')) {
    return { balance: 0, currency: 'USD', lastUpdated: null };
  }
  
  if (path.includes('/calls') || path.includes('/history')) {
    return { calls: [], total: 0, hasMore: false };
  }
  
  if (path.includes('/sip')) {
    return { sipAccounts: [], total: 0 };
  }
  
  if (path.includes('/dids')) {
    return { dids: [], total: 0 };
  }
  
  if (path.includes('/rates') || path.includes('/pricing')) {
    return { ratePlans: [], lastUpdated: null };
  }
  
  if (path.includes('/statistics') || path.includes('/stats')) {
    return { statistics: null, message: 'Statistics temporarily unavailable' };
  }

  return null;
};

// Main error handling middleware
const errorHandler = (err, req, res, next) => {
  const error = classifyError(err);
  
  // Log error with context
  const errorContext = {
    error: {
      message: error.message,
      type: error.type,
      code: error.code,
      statusCode: error.statusCode,
      stack: error.stack
    },
    request: {
      method: req.method,
      url: req.url,
      path: req.path,
      query: req.query,
      params: req.params,
      ip: req.ip,
      userAgent: req.get('User-Agent')
    },
    user: req.session?.user ? {
      id: req.session.user.id,
      email: req.session.user.email,
      role: req.session.role
    } : null,
    timestamp: new Date().toISOString()
  };

  // Log based on severity
  if (error.statusCode >= 500) {
    logger.error('Server Error', errorContext);
  } else if (error.statusCode >= 400) {
    logger.warn('Client Error', errorContext);
  } else {
    logger.info('Request Error', errorContext);
  }

  // Prepare error response
  const errorResponse = {
    error: {
      type: error.type,
      message: error.message,
      code: error.code,
      timestamp: new Date().toISOString()
    }
  };

  // Add additional error details in development
  if (config.nodeEnv === 'development') {
    errorResponse.error.stack = error.stack;
    if (error.originalError) {
      errorResponse.error.originalError = error.originalError.message;
    }
    if (error.details) {
      errorResponse.error.details = error.details;
    }
  }

  // Add retry information for rate limits
  if (error instanceof RateLimitError && error.retryAfter) {
    errorResponse.retryAfter = error.retryAfter;
    res.set('Retry-After', error.retryAfter);
  }

  // Handle different response formats
  if (req.xhr || req.headers.accept?.includes('application/json')) {
    // JSON API response
    return res.status(error.statusCode).json(errorResponse);
  }

  // HTML response for web pages
  if (req.accepts('html')) {
    // Try to provide fallback data for certain errors
    let fallbackData = null;
    if (error instanceof MagnusBillingError && error.statusCode >= 500) {
      fallbackData = getFallbackResponse(error, req);
    }

    // Render appropriate error page
    const errorPage = getErrorPage(error.statusCode);
    return res.status(error.statusCode).render(errorPage, {
      error: errorResponse.error,
      fallbackData,
      user: req.session?.user || null
    });
  }

  // Default response
  res.status(error.statusCode).send(errorResponse.error.message);
};

// Get appropriate error page template
const getErrorPage = (statusCode) => {
  switch (statusCode) {
    case 401:
      return 'pages/unauthorized';
    case 403:
      return 'pages/forbidden';
    case 404:
      return 'pages/not-found';
    case 429:
      return 'pages/rate-limit';
    case 500:
    case 502:
    case 503:
    case 504:
      return 'pages/server-error';
    default:
      return 'pages/error';
  }
};

// 404 handler for unmatched routes
const notFoundHandler = (req, res, next) => {
  const error = new NotFoundError(`Route ${req.method} ${req.path} not found`);
  next(error);
};

// Async error wrapper
const asyncHandler = (fn) => {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
};

// Validation error handler for express-validator
const handleValidationErrors = (req, res, next) => {
  const { validationResult } = require('express-validator');
  const errors = validationResult(req);
  
  if (!errors.isEmpty()) {
    const errorDetails = errors.array().map(error => ({
      field: error.param,
      message: error.msg,
      value: error.value
    }));
    
    const validationError = new ValidationError(
      'Validation failed',
      errorDetails
    );
    
    return next(validationError);
  }
  
  next();
};

module.exports = {
  // Error classes
  AppError,
  ValidationError,
  AuthenticationError,
  AuthorizationError,
  NotFoundError,
  MagnusBillingError,
  PaymentError,
  RateLimitError,
  
  // Middleware
  errorHandler,
  notFoundHandler,
  asyncHandler,
  handleValidationErrors,
  
  // Helpers
  classifyError,
  getFallbackResponse
};
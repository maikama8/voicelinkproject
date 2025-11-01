const Joi = require('joi');
const { ValidationError } = require('../middleware/errorHandler');

// Common validation schemas
const schemas = {
  // User registration
  userRegistration: Joi.object({
    username: Joi.string()
      .alphanum()
      .min(3)
      .max(30)
      .required()
      .messages({
        'string.alphanum': 'Username must contain only alphanumeric characters',
        'string.min': 'Username must be at least 3 characters long',
        'string.max': 'Username cannot exceed 30 characters',
        'any.required': 'Username is required'
      }),
    
    email: Joi.string()
      .email()
      .required()
      .messages({
        'string.email': 'Please provide a valid email address',
        'any.required': 'Email is required'
      }),
    
    password: Joi.string()
      .min(8)
      .pattern(new RegExp('^(?=.*[a-z])(?=.*[A-Z])(?=.*[0-9])(?=.*[!@#\$%\^&\*])'))
      .required()
      .messages({
        'string.min': 'Password must be at least 8 characters long',
        'string.pattern.base': 'Password must contain at least one lowercase letter, one uppercase letter, one number, and one special character',
        'any.required': 'Password is required'
      }),
    
    firstName: Joi.string()
      .min(1)
      .max(50)
      .required()
      .messages({
        'string.min': 'First name is required',
        'string.max': 'First name cannot exceed 50 characters',
        'any.required': 'First name is required'
      }),
    
    lastName: Joi.string()
      .min(1)
      .max(50)
      .required()
      .messages({
        'string.min': 'Last name is required',
        'string.max': 'Last name cannot exceed 50 characters',
        'any.required': 'Last name is required'
      }),
    
    phone: Joi.string()
      .pattern(new RegExp('^[+]?[1-9]\\d{1,14}$'))
      .optional()
      .messages({
        'string.pattern.base': 'Please provide a valid phone number'
      }),
    
    company: Joi.string()
      .max(100)
      .optional()
      .messages({
        'string.max': 'Company name cannot exceed 100 characters'
      })
  }),

  // User login
  userLogin: Joi.object({
    email: Joi.string()
      .email()
      .when('username', { is: Joi.exist(), then: Joi.optional(), otherwise: Joi.required() })
      .messages({
        'string.email': 'Please provide a valid email address'
      }),
    
    username: Joi.string()
      .when('email', { is: Joi.exist(), then: Joi.optional(), otherwise: Joi.required() })
      .messages({
        'any.required': 'Username or email is required'
      }),
    
    password: Joi.string()
      .required()
      .messages({
        'any.required': 'Password is required'
      })
  }),

  // Profile update
  profileUpdate: Joi.object({
    firstName: Joi.string().min(1).max(50).optional(),
    lastName: Joi.string().min(1).max(50).optional(),
    phone: Joi.string().pattern(new RegExp('^[+]?[1-9]\\d{1,14}$')).optional(),
    company: Joi.string().max(100).optional(),
    address: Joi.object({
      street: Joi.string().max(200).optional(),
      city: Joi.string().max(100).optional(),
      state: Joi.string().max(100).optional(),
      zipCode: Joi.string().max(20).optional(),
      country: Joi.string().length(2).uppercase().optional()
    }).optional()
  }),

  // Credit addition
  creditAddition: Joi.object({
    amount: Joi.number()
      .positive()
      .precision(2)
      .min(1)
      .max(10000)
      .required()
      .messages({
        'number.positive': 'Amount must be positive',
        'number.min': 'Minimum credit amount is $1.00',
        'number.max': 'Maximum credit amount is $10,000.00',
        'any.required': 'Amount is required'
      }),
    
    paymentMethod: Joi.string()
      .valid('stripe', 'paypal')
      .required()
      .messages({
        'any.only': 'Payment method must be either stripe or paypal',
        'any.required': 'Payment method is required'
      }),
    
    paymentToken: Joi.string()
      .required()
      .messages({
        'any.required': 'Payment token is required'
      })
  }),

  // SIP account creation
  sipAccountCreation: Joi.object({
    username: Joi.string()
      .alphanum()
      .min(3)
      .max(20)
      .optional(),
    
    password: Joi.string()
      .min(8)
      .max(50)
      .optional(),
    
    description: Joi.string()
      .max(200)
      .optional()
  }),

  // DID purchase
  didPurchase: Joi.object({
    didNumber: Joi.string()
      .pattern(new RegExp('^[+]?[1-9]\\d{1,14}$'))
      .required()
      .messages({
        'string.pattern.base': 'Please provide a valid DID number',
        'any.required': 'DID number is required'
      }),
    
    routingType: Joi.string()
      .valid('sip', 'forward', 'voicemail')
      .default('sip')
      .messages({
        'any.only': 'Routing type must be sip, forward, or voicemail'
      }),
    
    routingDestination: Joi.string()
      .when('routingType', {
        is: 'forward',
        then: Joi.string().pattern(new RegExp('^[+]?[1-9]\\d{1,14}$')).required(),
        otherwise: Joi.optional()
      })
      .messages({
        'string.pattern.base': 'Please provide a valid forwarding number'
      })
  }),

  // Call history filters
  callHistoryFilters: Joi.object({
    startDate: Joi.date()
      .iso()
      .max('now')
      .optional()
      .messages({
        'date.max': 'Start date cannot be in the future'
      }),
    
    endDate: Joi.date()
      .iso()
      .min(Joi.ref('startDate'))
      .max('now')
      .optional()
      .messages({
        'date.min': 'End date must be after start date',
        'date.max': 'End date cannot be in the future'
      }),
    
    destination: Joi.string()
      .pattern(new RegExp('^[+]?[1-9]\\d{1,14}$'))
      .optional()
      .messages({
        'string.pattern.base': 'Please provide a valid destination number'
      }),
    
    callType: Joi.string()
      .valid('inbound', 'outbound', 'local', 'international')
      .optional(),
    
    limit: Joi.number()
      .integer()
      .min(1)
      .max(1000)
      .default(50)
      .optional(),
    
    offset: Joi.number()
      .integer()
      .min(0)
      .default(0)
      .optional()
  }),

  // Contact form
  contactForm: Joi.object({
    name: Joi.string()
      .min(1)
      .max(100)
      .required()
      .messages({
        'string.min': 'Name is required',
        'string.max': 'Name cannot exceed 100 characters',
        'any.required': 'Name is required'
      }),
    
    email: Joi.string()
      .email()
      .required()
      .messages({
        'string.email': 'Please provide a valid email address',
        'any.required': 'Email is required'
      }),
    
    company: Joi.string()
      .max(100)
      .optional()
      .messages({
        'string.max': 'Company name cannot exceed 100 characters'
      }),
    
    message: Joi.string()
      .min(10)
      .max(2000)
      .required()
      .messages({
        'string.min': 'Message must be at least 10 characters long',
        'string.max': 'Message cannot exceed 2000 characters',
        'any.required': 'Message is required'
      })
  }),

  // Pagination
  pagination: Joi.object({
    page: Joi.number()
      .integer()
      .min(1)
      .default(1)
      .optional(),
    
    limit: Joi.number()
      .integer()
      .min(1)
      .max(100)
      .default(20)
      .optional(),
    
    sortBy: Joi.string()
      .optional(),
    
    sortOrder: Joi.string()
      .valid('asc', 'desc')
      .default('desc')
      .optional()
  })
};

// Validation middleware factory
const validate = (schema, property = 'body') => {
  return (req, res, next) => {
    const { error, value } = schema.validate(req[property], {
      abortEarly: false,
      stripUnknown: true,
      convert: true
    });

    if (error) {
      const details = error.details.map(detail => ({
        field: detail.path.join('.'),
        message: detail.message,
        value: detail.context?.value
      }));

      return next(new ValidationError('Validation failed', details));
    }

    // Replace the original data with validated and sanitized data
    req[property] = value;
    next();
  };
};

// Specific validation middleware
const validateRegistration = validate(schemas.userRegistration);
const validateLogin = validate(schemas.userLogin);
const validateProfileUpdate = validate(schemas.profileUpdate);
const validateCreditAddition = validate(schemas.creditAddition);
const validateSipAccountCreation = validate(schemas.sipAccountCreation);
const validateDidPurchase = validate(schemas.didPurchase);
const validateCallHistoryFilters = validate(schemas.callHistoryFilters, 'query');
const validateContactForm = validate(schemas.contactForm);
const validatePagination = validate(schemas.pagination, 'query');

// Custom validation functions
const validateCustomerId = (req, res, next) => {
  const customerId = req.params.customerId || req.body.customerId;
  
  if (!customerId) {
    return next(new ValidationError('Customer ID is required'));
  }
  
  if (!/^[a-zA-Z0-9_-]+$/.test(customerId)) {
    return next(new ValidationError('Invalid customer ID format'));
  }
  
  next();
};

const validateDateRange = (req, res, next) => {
  const { startDate, endDate } = req.query;
  
  if (startDate && endDate) {
    const start = new Date(startDate);
    const end = new Date(endDate);
    
    if (start > end) {
      return next(new ValidationError('Start date must be before end date'));
    }
    
    // Limit date range to prevent excessive queries
    const daysDiff = (end - start) / (1000 * 60 * 60 * 24);
    if (daysDiff > 365) {
      return next(new ValidationError('Date range cannot exceed 365 days'));
    }
  }
  
  next();
};

module.exports = {
  schemas,
  validate,
  validateRegistration,
  validateLogin,
  validateProfileUpdate,
  validateCreditAddition,
  validateSipAccountCreation,
  validateDidPurchase,
  validateCallHistoryFilters,
  validateContactForm,
  validatePagination,
  validateCustomerId,
  validateDateRange
};
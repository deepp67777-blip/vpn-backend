const express = require('express');
const cors = require('cors');
const compression = require('compression');
const helmet = require('helmet');
const morgan = require('morgan');
const rateLimit = require('express-rate-limit');
const dotenv = require('dotenv');
const serverRoutes = require('./routes/serverRoutes');
const rewardRoutes = require('./routes/rewardRoutes');
const stealthRoutes = require('./routes/stealthRoutes');
const { fetchAndCacheServers } = require('./controllers/serverController');

dotenv.config();

const app = express();
app.set('trust proxy', 1);

// Rate limiting - tuned for mobile clients that refresh server lists.
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.RATE_LIMIT_MAX || 120),
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many requests, please try again later.' },
});

const requireApiKey = (req, res, next) => {
  if (req.originalUrl.startsWith('/api/v1/rewards/admob-ssv')) return next();
  if (!process.env.API_KEY) return next();
  if (req.get('X-API-Key') === process.env.API_KEY) return next();
  return res.status(401).json({ success: false, error: 'Unauthorized client.' });
};

const apiRateLimit = (req, res, next) => {
  if (req.originalUrl.startsWith('/api/v1/rewards/admob-ssv')) return next();
  return apiLimiter(req, res, next);
};

// Middleware
app.use(compression());
app.use(helmet());
app.use(cors({
  origin: '*', // Allow all origins for mobile apps (can't restrict by domain)
  methods: ['GET', 'POST'],
  allowedHeaders: [
    'Content-Type',
    'X-API-Key',
    'X-App-Version',
    'X-App-Platform',
    'X-Install-ID',
  ],
}));
app.use(express.json({ limit: '16kb' }));
if (process.env.NODE_ENV !== 'production') {
  app.use(morgan('dev'));
}

// Apply rate limiting to API routes
app.use('/api/', apiRateLimit);
app.use('/api/', requireApiKey);

// Routes
app.use('/api/v1/servers', serverRoutes);
app.use('/api/v1/rewards', rewardRoutes);

// Stealth route — camouflaged as a monitoring endpoint.
// Rate-limited and API-key protected via the /api/ prefix.
app.use('/api/v1/monitoring/health-check', stealthRoutes);

app.get('/', (req, res) => {
  res.send('<h1>Arion VPN API is Live 🚀</h1><p>Use <b>/api/v1/servers</b> to get the server list.</p>');
});

// Health check
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'success', message: 'API is running' });
});

const PORT = process.env.PORT || 5000;
const PREWARM_SERVER_CACHE_ON_STARTUP =
  process.env.PREWARM_SERVER_CACHE_ON_STARTUP === 'true';

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running in ${process.env.NODE_ENV || 'development'} mode on port ${PORT}`);

  if (!PREWARM_SERVER_CACHE_ON_STARTUP) {
    console.log('[Startup] Server cache prewarm skipped.');
    return;
  }

  console.log('[Startup] Pre-warming server cache...');
  fetchAndCacheServers()
    .then(() => {
      console.log('[Startup] Cache is hot and ready.');
    })
    .catch((error) => {
      console.warn('[Startup] Cache prewarm failed:', error.message);
    });
});

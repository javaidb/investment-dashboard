# Investment Dashboard Setup Guide

## Prerequisites

Before setting up the investment dashboard, you'll need to install:

1. **Node.js** (version 16 or higher)
   - Download from: https://nodejs.org/
   - This will also install npm (Node Package Manager)

2. **Git** (if not already installed)
   - Download from: https://git-scm.com/

## Installation Steps

### 1. Install Dependencies

Open a terminal/command prompt in the project directory and run:

```bash
# Install root dependencies
npm install

# Install backend dependencies
cd server
npm install

# Install frontend dependencies
cd ../client
npm install

# Return to root directory
cd ..
```

### 2. Set Up Environment Variables

1. Copy the environment example file:
   ```bash
   cd server
   copy env.example .env
   ```

2. Edit the `.env` file and add your API keys:
   ```
   # Server Configuration
   PORT=5000
   NODE_ENV=development

   # API Keys (Get these from the respective services)
   ALPHA_VANTAGE_API_KEY=your_alpha_vantage_api_key_here
   COINGECKO_API_KEY=your_coingecko_api_key_here

   # Rate Limiting
   RATE_LIMIT_WINDOW_MS=900000
   RATE_LIMIT_MAX_REQUESTS=100

   # Data Refresh Intervals (in minutes)
   STOCK_REFRESH_INTERVAL=5
   CRYPTO_REFRESH_INTERVAL=2
   ```

3. Create the personal client data files from their templates. They are
   gitignored, and the client build fails without them:
   ```bash
   cd client/src/data
   copy tfsa-personal.example.ts tfsa-personal.ts
   copy rrsp-personal.example.ts rrsp-personal.ts
   copy position-seeds.example.ts position-seeds.ts
   ```

### 3. Get API Keys

#### Alpha Vantage (Stocks)
1. Go to https://www.alphavantage.co/
2. Sign up for a free account
3. Get your API key from the dashboard
4. Add it to the `.env` file

#### CoinGecko (Cryptocurrencies)
1. Go to https://www.coingecko.com/en/api
2. Sign up for a free account
3. Get your API key from the dashboard
4. Add it to the `.env` file

### 4. Start the Application

#### Development Mode (Recommended)
```bash
# Start both backend and frontend simultaneously
npm run dev
```

#### Or start them separately:
```bash
# Terminal 1 - Start backend
npm run server

# Terminal 2 - Start frontend
npm run client
```

### 5. Access the Dashboard

- **Frontend**: http://localhost:3000
- **Backend API**: http://localhost:5000
- **API Health Check**: http://localhost:5000/api/health

## Features

### Dashboard Overview
- Real-time stock and crypto prices
- Trending investments
- Portfolio summary statistics
- Quick action buttons

### Search Functionality
- Search for stocks and cryptocurrencies
- Real-time price data
- Detailed investment information
- Filter by type (stock/crypto)

### Portfolio Management
- Upload CSV files with trading history
- Automatic profit/loss calculations
- Current holdings analysis
- Real-time portfolio value updates

## CSV Format Support

The system supports two CSV formats:

### Crypto Exchange Format
Your crypto trading CSV should include these columns:
- `symbol` - Crypto symbol (e.g., BTC, ETH)
- `date` - Transaction date (YYYY-MM-DD)
- `action` - buy or sell
- `quantity` - Number of coins
- `total amount` - Total amount in CAD
- `type` - 'c' for crypto

Example:
```csv
symbol,date,action,quantity,total amount,type
BTC,2024-01-15,buy,0.5,22500.00,c
ETH,2024-02-20,sell,2.0,5600.00,c
```

### Wealthsimple Format
Your Wealthsimple trading CSV should include these columns:
- `date` - Transaction date (YYYY-MM-DD)
- `transaction` - BUY or SELL (only these are processed)
- `description` - Contains symbol and shares info
- `amount` - Transaction amount in CAD (negative for BUY, positive for SELL)
- `balance` - Account balance (ignored)

Example:
```csv
date,transaction,description,amount,balance
2024-01-15,BUY,"AAPL - Apple Inc: Bought 10.0000 shares",-1502.50,848.50
2024-02-20,SELL,"AAPL - Apple Inc: Sold 5.0000 shares",778.75,1627.25
```

**File Organization**: Place crypto CSV files in the `crypto/` folder and Wealthsimple CSV files in the `wealthsimple/` folder. Empty files are automatically ignored.

**Currency Handling**: All CSV amounts are processed as CAD. Current market prices (in USD) are automatically converted to CAD using real-time exchange rates for accurate profit/loss calculations.

## Questrade API Sync (replaces manual Activities exports)

Instead of downloading Activities CSVs from Questrade, the dashboard can pull trades directly from the official Questrade API.

### One-time setup

1. Log in to Questrade and open the **API centre** (App Hub → API centre).
2. Click **Register a personal app**, give it a name (e.g. "Investment Dashboard").
3. Click **Generate new token** — this produces a refresh token string.
4. In the dashboard, go to the **Upload** page → **Questrade API Sync** card, paste the token, and click **Connect**.

Alternatively, seed the first token via `server/.env`:

```env
QUESTRADE_REFRESH_TOKEN=your_token_here
```

### How it works

- **Token rotation**: Questrade refresh tokens are single-use; each API session exchange returns a new one, which the server persists to `server/data/questrade/tokens.json` (git-ignored). If the server is offline long enough for the token to expire (~3 days unused), generate a new token and reconnect.
- **Coexistence with CSVs**: existing `server/uploads/questrade/` CSVs remain the source of truth for the period they cover. The sync only counts API trades dated *after* the latest CSV coverage date (parsed from the `Activities_for_..._to_DDMonYYYY.csv` filenames), so nothing is ever double-counted. Keep the old CSVs — Questrade's API only serves ~16 months of history.
- **Sync cadence**: click **Sync Now** on the Upload page, or let the built-in scheduler run it automatically every day at 6pm and 5 minutes after the server starts (daily, weekends included, so the refresh token never sits unused long enough to lapse). Each sync re-fetches a 7-day overlap window to catch late-settling trades, then reprocesses the portfolio if new trades arrived.
- **Endpoints**: `GET /api/questrade/status`, `POST /api/questrade/token`, `POST /api/questrade/sync` (optional body `{ "startDate": "2026-01-01" }` to force a wider re-fetch).

## Troubleshooting

### Common Issues

1. **Port already in use**
   - Change the PORT in server/.env file
   - Or kill the process using the port

2. **API key errors**
   - Verify your API keys are correct
   - Check if you've exceeded free tier limits

3. **CORS errors**
   - Ensure the frontend is running on localhost:3000
   - Check the CORS configuration in server/index.js

4. **Module not found errors**
   - Run `npm install` in both server and client directories
   - Clear node_modules and reinstall if needed

### Development Tips

1. **Backend Development**
   - Server runs on port 5000
   - API endpoints are prefixed with `/api`
   - Check server logs for debugging

2. **Frontend Development**
   - React app runs on port 3000
   - Hot reload enabled for development
   - Check browser console for errors

3. **Data Refresh**
   - Stock data refreshes every 5 minutes
   - Crypto data refreshes every 2 minutes
   - Manual refresh available in the UI

## Production Deployment

For production deployment:

1. Build the frontend:
   ```bash
   cd client
   npm run build
   ```

2. Set NODE_ENV=production in server/.env

3. Deploy the server directory to your hosting platform

4. The server will serve the built React app automatically

## API Endpoints

### Stocks
- `GET /api/stocks/quote/:symbol` - Get stock quote
- `GET /api/stocks/search/:query` - Search stocks
- `POST /api/stocks/quotes` - Get multiple quotes

### Cryptocurrencies
- `GET /api/crypto/price/:id` - Get crypto price
- `GET /api/crypto/search/:query` - Search crypto
- `GET /api/crypto/trending` - Get trending crypto
- `POST /api/crypto/prices` - Get multiple prices

### Portfolio
- `POST /api/portfolio/upload` - Upload CSV file
- `GET /api/portfolio` - Get all portfolios
- `GET /api/portfolio/:id` - Get specific portfolio
- `DELETE /api/portfolio/:id` - Delete portfolio

### Search
- `GET /api/search/:query` - Search both stocks and crypto
- `GET /api/search/trending/all` - Get trending items
- `GET /api/search/details/:symbol` - Get detailed info

## Support

If you encounter any issues:

1. Check the console logs for error messages
2. Verify all dependencies are installed
3. Ensure API keys are valid and have sufficient quota
4. Check that all required ports are available

## License

This project is licensed under the MIT License. 
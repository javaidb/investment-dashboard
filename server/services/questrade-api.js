const axios = require('axios');
const fs = require('fs');
const path = require('path');

// Questrade OAuth 2.0 client for personal apps.
// Auth model: the user generates a refresh token in Questrade's API centre.
// Each exchange returns a NEW refresh token and invalidates the old one, so
// the rotated token must be persisted immediately or API access is lost and
// the user has to generate a fresh token manually.
const LOGIN_URL = 'https://login.questrade.com/oauth2/token';
const DATA_DIR = path.join(__dirname, '../data/questrade');
const TOKEN_FILE = path.join(DATA_DIR, 'tokens.json');

// Access tokens live ~30 minutes; kept in memory only
let session = null; // { accessToken, apiServer, expiresAt }

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function loadTokenFile() {
  try {
    if (fs.existsSync(TOKEN_FILE)) {
      return JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8'));
    }
  } catch (error) {
    console.warn('⚠️ Could not read Questrade token file:', error.message);
  }
  return null;
}

function saveRefreshToken(refreshToken) {
  ensureDataDir();
  fs.writeFileSync(TOKEN_FILE, JSON.stringify({
    refreshToken,
    updatedAt: new Date().toISOString()
  }, null, 2));
}

function getStoredRefreshToken() {
  const tokenFile = loadTokenFile();
  if (tokenFile && tokenFile.refreshToken) {
    return tokenFile.refreshToken;
  }
  // Allow seeding the first token from .env; rotation moves it to the token file
  return process.env.QUESTRADE_REFRESH_TOKEN || null;
}

function isConfigured() {
  return !!getStoredRefreshToken();
}

function getTokenInfo() {
  const tokenFile = loadTokenFile();
  return {
    configured: isConfigured(),
    tokenUpdatedAt: tokenFile ? tokenFile.updatedAt : null
  };
}

async function refreshSession() {
  const refreshToken = getStoredRefreshToken();
  if (!refreshToken) {
    throw new Error('Questrade is not connected. Provide a refresh token first.');
  }

  let response;
  try {
    response = await axios.get(LOGIN_URL, {
      params: { grant_type: 'refresh_token', refresh_token: refreshToken },
      timeout: 15000
    });
  } catch (error) {
    if (error.response && (error.response.status === 400 || error.response.status === 401)) {
      throw new Error('Questrade refresh token was rejected. Generate a new token in the Questrade API centre and reconnect.');
    }
    throw new Error(`Questrade token refresh failed: ${error.message}`);
  }

  const { access_token, api_server, expires_in, refresh_token } = response.data;
  saveRefreshToken(refresh_token);

  session = {
    accessToken: access_token,
    apiServer: api_server, // e.g. https://api01.iq.questrade.com/
    expiresAt: Date.now() + (expires_in - 60) * 1000
  };
  console.log('🔑 Questrade session refreshed, API server:', api_server);
  return session;
}

async function getSession() {
  if (session && Date.now() < session.expiresAt) {
    return session;
  }
  return refreshSession();
}

async function apiGet(endpoint, params = {}) {
  let currentSession = await getSession();
  try {
    const response = await axios.get(`${currentSession.apiServer}${endpoint}`, {
      headers: { Authorization: `Bearer ${currentSession.accessToken}` },
      params,
      timeout: 30000
    });
    return response.data;
  } catch (error) {
    // Access token expired early - refresh once and retry
    if (error.response && error.response.status === 401) {
      currentSession = await refreshSession();
      const retryResponse = await axios.get(`${currentSession.apiServer}${endpoint}`, {
        headers: { Authorization: `Bearer ${currentSession.accessToken}` },
        params,
        timeout: 30000
      });
      return retryResponse.data;
    }
    const detail = error.response?.data?.message || error.message;
    throw new Error(`Questrade API request failed (${endpoint}): ${detail}`);
  }
}

async function getAccounts() {
  const data = await apiGet('v1/accounts');
  return data.accounts || [];
}

// Activities requests are capped at 31 days, so fetch in 30-day chunks.
// History is available roughly 16 months back.
async function getActivities(accountNumber, startDate, endDate) {
  const CHUNK_MS = 30 * 24 * 60 * 60 * 1000;
  const activities = [];
  let cursor = new Date(startDate);
  const end = new Date(endDate);

  while (cursor < end) {
    const chunkEnd = new Date(Math.min(cursor.getTime() + CHUNK_MS, end.getTime()));
    const data = await apiGet(`v1/accounts/${accountNumber}/activities`, {
      startTime: cursor.toISOString(),
      endTime: chunkEnd.toISOString()
    });
    activities.push(...(data.activities || []));
    cursor = chunkEnd;
  }

  return activities;
}

// Validates the token by exchanging it immediately (which also rotates it)
async function setRefreshToken(refreshToken) {
  saveRefreshToken(refreshToken.trim());
  session = null;
  return refreshSession();
}

module.exports = {
  isConfigured,
  getTokenInfo,
  setRefreshToken,
  getAccounts,
  getActivities
};

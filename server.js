require('dotenv').config();
const express = require('express');
const fetch = require('node-fetch');
const fs = require('fs');
const path = require('path');
const bodyParser = require('body-parser');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const { v4: uuidv4 } = require('uuid');

const app = express();
app.use(bodyParser.json());
app.use(cookieParser());
app.use(cors({ origin: true, credentials: true }));

const TOKENS_FILE = path.join(__dirname, 'tokens.json');
function readTokens() { try { return JSON.parse(fs.readFileSync(TOKENS_FILE)); } catch { return {}; } }
function writeTokens(obj) { fs.writeFileSync(TOKENS_FILE, JSON.stringify(obj, null, 2)); }

const CLIENT_ID = process.env.SLACK_CLIENT_ID;
const CLIENT_SECRET = process.env.SLACK_CLIENT_SECRET;
const BASE_URL = process.env.BASE_URL;
const REDIRECT_URI = process.env.REDIRECT_URI || `${BASE_URL}/oauth/callback`;

function pickToken(entry, preferUser = true) {
  const userTok = entry?.tokens?.authed_user?.access_token;
  const botTok  = entry?.tokens?.access_token;
  return preferUser ? (userTok || botTok) : (botTok || userTok);
}

async function slackCall(method, token, params = {}) {
  const url = new URL(`https://slack.com/api/${method}`);
  Object.entries(params).forEach(([k,v]) => (v !== undefined && v !== null) && url.searchParams.set(k, String(v)));
  const r = await fetch(url.toString(), { headers: { Authorization: `Bearer ${token}` } });
  return r.json();
}

// ---- OAuth start ----
app.get('/start_oauth', (req, res) => {
  const state = uuidv4();
  res.cookie('oauth_state', state, { httpOnly: true, sameSite: 'lax' });

  const botScopes = [
    'channels:read','groups:read','im:read','mpim:read',
    'chat:write'
  ].join(',');
  const userScopes = [
    'channels:history','groups:history','im:history','mpim:history',
    'users:read'
  ].join(',');

  const url = `https://slack.com/oauth/v2/authorize?client_id=${CLIENT_ID}` +
              `&scope=${encodeURIComponent(botScopes)}` +
              `&user_scope=${encodeURIComponent(userScopes)}` +
              `&redirect_uri=${encodeURIComponent(REDIRECT_URI)}` +
              `&state=${state}`;

  res.redirect(url);
});

app.get('/oauth/callback', async (req, res) => {
  const { code, state, error } = req.query;
  const cookieState = req.cookies['oauth_state'];
  if (error) return res.status(400).send("OAuth error: " + error);
  if (!code || state !== cookieState) return res.status(400).send("Invalid OAuth state.");

  const tokenRes = await fetch('https://slack.com/api/oauth.v2.access', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: CLIENT_ID, client_secret: CLIENT_SECRET, code, redirect_uri: REDIRECT_URI
    })
  });
  const tokenJson = await tokenRes.json();
  if (!tokenJson.ok) {
    console.error("Slack token error:", tokenJson);
    return res.status(500).send("Slack token exchange failed: " + JSON.stringify(tokenJson));
  }
  const teamId = tokenJson.team?.id || `team_${Date.now()}`;

  const tokens = readTokens();
  tokens[teamId] = { installed_at: new Date().toISOString(), tokens: tokenJson };
  writeTokens(tokens);

  const html = `
    <html><body>
    <script>
      (function(){
        const payload = { ok: true, team: ${JSON.stringify(tokenJson.team || {})} };
        if (window.opener) window.opener.postMessage({ type: 'slack_oauth_complete', payload }, '*');
        document.write('<p>Slack connected. You can close this tab.</p>');
        setTimeout(()=>window.close(), 1200);
      })();
    </script>
    </body></html>`;
  res.send(html);
});
// ---- End OAuth ----

// ---- API endpoints ----
app.get('/api/teams', (req, res) => { res.json(Object.keys(readTokens())); });

app.get('/api/conversations.list', async (req, res) => {
  const team = req.query.team;
  if (!team) return res.status(400).json({ error: 'team required' });
  const entry = readTokens()[team];
  if (!entry) return res.status(404).json({ error: 'team not connected' });

  const token = pickToken(entry, false);
  const j = await slackCall('conversations.list', token, { limit: 200 });
  res.json(j);
});

app.get('/api/conversations.history', async (req, res) => {
  const { team, channel } = req.query;
  if (!team || !channel) return res.status(400).json({ error: 'team & channel required' });
  const entry = readTokens()[team];
  if (!entry) return res.status(404).json({ error: 'team not connected' });

  const token = pickToken(entry, true);
  const j = await slackCall('conversations.history', token, { channel, limit: 50 });
  res.json(j);
});

app.get('/api/chat.getPermalink', async (req, res) => {
  const { team, channel, message_ts } = req.query;
  if (!team || !channel || !message_ts) return res.status(400).json({ error: 'team, channel, message_ts required' });
  const entry = readTokens()[team];
  if (!entry) return res.status(404).json({ error: 'team not connected' });

  const token = pickToken(entry, false);
  const j = await slackCall('chat.getPermalink', token, { channel, message_ts });
  res.json(j);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`OAuth proxy running on ${PORT}`));

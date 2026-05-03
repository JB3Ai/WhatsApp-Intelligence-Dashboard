/**
 * WhatsApp Intelligence Dashboard Server
 * ─────────────────────────────────────────────────────────────────────────
 * Bridges the WhatsApp MCP server, VoiceScript transcription, and provides
 * a unified REST API for the dashboard frontend.
 * ─────────────────────────────────────────────────────────────────────────
 */

require('dotenv').config();

const express = require('express');
const cors = require('cors');
const { spawn } = require('child_process');
const { v4: uuidv4 } = require('uuid');
const fetch = require('node-fetch');
const FormData = require('form-data');
const multer = require('multer');
const path = require('path');
const os = require('os');
const fs = require('fs');

// ── Configuration ───────────────────────────────────────────────────────
const {
  PORT = 4000,
  MCP_SERVER_PATH = 'C:\\Users\\jono\\.local\\bin\\uv.exe',
  MCP_CWD = path.resolve(__dirname, '..', 'whatsapp-mcp-server'),
  VOICESCRIPT_URL = 'http://localhost:3000',
} = process.env;

const MCP_ARGS = ['run', 'python', 'main.py'];

// ── State ───────────────────────────────────────────────────────────────
let mcpProcess = null;
let mcpReady = false;
let requestId = 0;
const pendingRequests = new Map();

// ── App Setup ───────────────────────────────────────────────────────────
const app = express();
const upload = multer({ dest: os.tmpdir(), limits: { fileSize: 25 * 1024 * 1024 } });

app.use(cors({ origin: '*' }));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ── Startup ──────────────────────────────────────────────────────────────
function startMcpServer() {
  if (!fs.existsSync(MCP_CWD)) {
    console.warn(`⚠️   MCP directory not found: ${MCP_CWD}`);
    console.warn('⚠️   Set MCP_CWD in .env to your whatsapp-mcp-server folder.');
    mcpReady = false;
    return;
  }

  console.log('🚀  Starting WhatsApp MCP server...');

  mcpProcess = spawn(MCP_SERVER_PATH, MCP_ARGS, {
    cwd: MCP_CWD,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  mcpProcess.on('error', (error) => {
    console.error(`❌  Failed to start MCP process: ${error.message}`);
    mcpReady = false;
  });

  // Handle stdout (MCP responses)
  mcpProcess.stdout.on('data', (data) => {
    try {
      const message = JSON.parse(data.toString());
      handleMcpResponse(message);
    } catch (e) {
      console.error('Failed to parse MCP response:', e.message);
    }
  });

  // Handle stderr (logging)
  mcpProcess.stderr.on('data', (data) => {
    console.log('[MCP]', data.toString().trim());
  });

  mcpProcess.on('close', (code) => {
    console.error(`❌  MCP process exited with code ${code}`);
    mcpReady = false;
    pendingRequests.clear();
  });

  mcpReady = true;
  console.log('✅  MCP server started');
}

// ── MCP Communication ────────────────────────────────────────────────────
function handleMcpResponse(message) {
  const { id, result, error } = message;
  if (id && pendingRequests.has(id)) {
    const { resolve, reject } = pendingRequests.get(id);
    pendingRequests.delete(id);

    if (error) {
      reject(new Error(error.message || 'MCP error'));
    } else {
      resolve(result);
    }
  }
}

async function callMcpTool(toolName, args) {
  return new Promise((resolve, reject) => {
    if (!mcpReady) {
      return reject(new Error('MCP server not ready'));
    }

    const id = String(++requestId);
    const request = {
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: {
        name: toolName,
        arguments: args,
      },
    };

    const timeout = setTimeout(() => {
      pendingRequests.delete(id);
      reject(new Error(`MCP request timeout for ${toolName}`));
    }, 30000);

    pendingRequests.set(id, {
      resolve: (result) => {
        clearTimeout(timeout);
        resolve(result);
      },
      reject: (err) => {
        clearTimeout(timeout);
        reject(err);
      },
    });

    mcpProcess.stdin.write(JSON.stringify(request) + '\n');
  });
}

// ── REST API Endpoints ───────────────────────────────────────────────────

// Health check
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    mcp: mcpReady ? 'connected' : 'disconnected',
    mcpCwd: MCP_CWD,
    voicescript: VOICESCRIPT_URL,
  });
});

// Search contacts
app.get('/api/contacts/search', async (req, res) => {
  try {
    const { query } = req.query;
    if (!query) return res.status(400).json({ error: 'query required' });

    const result = await callMcpTool('search_contacts', { query });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// List chats
app.get('/api/chats', async (req, res) => {
  try {
    const { query, limit = 20, page = 0, sort_by = 'last_active' } = req.query;

    const result = await callMcpTool('list_chats', {
      query: query || null,
      limit: parseInt(limit),
      page: parseInt(page),
      sort_by,
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get specific chat
app.get('/api/chats/:jid', async (req, res) => {
  try {
    const { jid } = req.params;
    const result = await callMcpTool('get_chat', { chat_jid: jid });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// List messages in chat
app.get('/api/messages', async (req, res) => {
  try {
    const {
      chat_jid,
      query,
      limit = 20,
      page = 0,
      after,
      before,
    } = req.query;

    const result = await callMcpTool('list_messages', {
      chat_jid: chat_jid || null,
      query: query || null,
      limit: parseInt(limit),
      page: parseInt(page),
      after: after || null,
      before: before || null,
      include_context: true,
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get message context
app.get('/api/messages/:id/context', async (req, res) => {
  try {
    const { id } = req.params;
    const { before = 5, after = 5 } = req.query;

    const result = await callMcpTool('get_message_context', {
      message_id: id,
      before: parseInt(before),
      after: parseInt(after),
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Send message
app.post('/api/messages/send', async (req, res) => {
  try {
    const { recipient, message } = req.body;
    if (!recipient || !message) {
      return res.status(400).json({ error: 'recipient and message required' });
    }

    const result = await callMcpTool('send_message', { recipient, message });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Download media
app.post('/api/media/download', async (req, res) => {
  try {
    const { message_id, chat_jid } = req.body;
    if (!message_id || !chat_jid) {
      return res.status(400).json({ error: 'message_id and chat_jid required' });
    }

    const result = await callMcpTool('download_media', { message_id, chat_jid });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Transcribe audio (proxy to VoiceScript)
app.post('/api/transcribe', upload.single('audio'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'audio file required' });
    }

    const form = new FormData();
    form.append('audio', fs.createReadStream(req.file.path), {
      filename: req.file.originalname,
      contentType: req.file.mimetype,
    });

    const response = await fetch(`${VOICESCRIPT_URL}/transcribe`, {
      method: 'POST',
      body: form,
      headers: form.getHeaders(),
    });

    const data = await response.json();

    // Clean up temp file
    fs.unlink(req.file.path, () => {});

    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Start Server ─────────────────────────────────────────────────────────
startMcpServer();

app.listen(PORT, () => {
  console.log('\n╔═════════════════════════════════════════════╗');
  console.log('║  WhatsApp Intelligence Dashboard Server    ║');
  console.log('╚═════════════════════════════════════════════╝');
  console.log(`\n  🟢  Listening on  http://localhost:${PORT}`);
  console.log(`  📱  Dashboard     http://localhost:${PORT}`);
  console.log(`  🎙️   VoiceScript   ${VOICESCRIPT_URL}\n`);
});

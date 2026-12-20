const makeWASocket = require('@whiskeysockets/baileys').default;
const { useMultiFileAuthState, DisconnectReason, delay } = require('@whiskeysockets/baileys');
const pino = require('pino');
const fs = require('fs');
const path = require('path');
const config = require('./config');

const dbPath = path.join(__dirname, 'database.json');
const botStates = new Map();
let botSock = null;

function readDb() {
  try {
    if (!fs.existsSync(dbPath)) {
      return { botConfig: { ownerId: '', resellers: [] }, users: {}, history: {} };
    }
    return JSON.parse(fs.readFileSync(dbPath, 'utf8'));
  } catch (err) {
    console.error('Error reading database:', err);
    return { botConfig: { ownerId: '', resellers: [] }, users: {}, history: {} };
  }
}

function writeDb(db) {
  try {
    fs.writeFileSync(dbPath, JSON.stringify(db, null, 2), 'utf8');
    return true;
  } catch (err) {
    console.error('Error writing database:', err);
    return false;
  }
}

function normalizeNumber(input) {
  let n = String(input || '').replace(/[^0-9]/g, '');
  if (n.startsWith('08')) n = '62' + n.slice(1);
  if (n.startsWith('8')) n = '62' + n;
  return n;
}

function toJid(input) {
  const n = normalizeNumber(input);
  return n ? `${n}@s.whatsapp.net` : '';
}

function getRole(jid, db) {
  const clean = normalizeNumber(jid.split('@')[0]);
  const ownerId = normalizeNumber(db.botConfig?.ownerId || '');
  const resellers = (db.botConfig?.resellers || []).map(x => normalizeNumber(x));
  if (ownerId && clean === ownerId) return 'Owner';
  if (resellers.includes(clean)) return 'Reseller';
  return 'Guest';
}

function getMainMenu(role) {
  const rows = [];
  if (role === 'Owner' || role === 'Reseller') {
    rows.push({ title: '👤 Buat User Baru', description: 'Tambah akun operator', id: 'menu_create' });
    rows.push({ title: '❌ Hapus User', description: 'Hapus akun operator', id: 'menu_delete' });
    rows.push({ title: '📋 Daftar User', description: 'Lihat semua akun', id: 'menu_list' });
  }
  rows.push({ title: 'ℹ️ Info Akun', description: 'Lihat info akun kamu', id: 'menu_info' });
  if (role === 'Owner') {
    rows.push({ title: '👑 + Reseller', description: 'Tambah reseller', id: 'menu_add_reseller' });
    rows.push({ title: '🗑️ - Reseller', description: 'Hapus reseller', id: 'menu_del_reseller' });
  }
  return {
    text: '⚡ THE EXECUTOR WA PANEL ⚡\n\nPilih menu di bawah:',
    footer: 'Powered by Baileys',
    title: 'Menu Utama',
    buttonText: 'Buka Menu',
    sections: [{ title: 'Menu Utama', rows }]
  };
}

async function startBot() {
  const sessionDir = path.join(__dirname, 'sessions_bot');
  if (!fs.existsSync(sessionDir)) fs.mkdirSync(sessionDir, { recursive: true });

  const { state, saveCreds } = await useMultiFileAuthState(sessionDir);

  botSock = makeWASocket({
    auth: state,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false
  });

  botSock.ev.on('creds.update', saveCreds);

  botSock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect } = update;
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      console.log('[BOT-WA] Koneksi tertutup. Reconnect...');
      if (code !== DisconnectReason.loggedOut) {
        setTimeout(startBot, 5000);
      }
    } else if (connection === 'open') {
      console.log('✅ Bot WhatsApp siap digunakan.');
    }
  });

  if (!botSock.authState.creds.registered) {
    const phone = config.BOT_WA_NUMBER;
    if (!phone) {
      console.error('❌ BOT_WA_NUMBER belum diisi di config.js');
      return;
    }
    const clean = normalizeNumber(phone);
    await delay(3000);
    const code = await botSock.requestPairingCode(clean);
    console.log('🔑 Pairing code Bot WA:', code);
  }

  botSock.ev.on('messages.upsert', async (m) => {
    const msg = m.messages[0];
    if (!msg.message || msg.key.fromMe) return;

    const from = msg.key.remoteJid;
    let text = '';
    if (msg.message.conversation) text = msg.message.conversation;
    else if (msg.message.extendedTextMessage) text = msg.message.extendedTextMessage.text || '';
    else if (msg.message.buttonsResponseMessage) text = msg.message.buttonsResponseMessage.selectedButtonId || '';
    else if (msg.message.listResponseMessage) text = msg.message.listResponseMessage.singleSelectReply?.selectedRowId || '';
    text = text.trim();
    if (!text) return;

    const db = readDb();
    const role = getRole(from, db);
    const state = botStates.get(from);

    if (text === '.start' || text === '.menu' || text === '.help') {
      await botSock.sendMessage(from, {
        text: `⚡ THE EXECUTOR WA PANEL ⚡\n\nNomor: ${from.split('@')[0]}\nRole: ${role}`
      });
      await botSock.sendMessage(from, getMainMenu(role));
      return;
    }

    if (text === '.info') {
      await botSock.sendMessage(from, {
        text: `ℹ️ INFO AKUN\nNomor: ${from.split('@')[0]}\nRole: ${role}`
      });
      return;
    }

    if (text === '.list' && (role === 'Owner' || role === 'Reseller')) {
      const users = db.users || {};
      const list = Object.keys(users).map((u, i) =>
        `${i + 1}. ${users[u].username} [${users[u].status}]\n   Exp: ${users[u].activeUntil} | Limit: ${users[u].limit}`
      ).join('\n\n') || 'Belum ada user.';
      await botSock.sendMessage(from, { text: `👥 DAFTAR USER\n\n${list}` });
      return;
    }

    if (text === '.create' && (role === 'Owner' || role === 'Reseller')) {
      botStates.set(from, { step: 'input_username' });
      await botSock.sendMessage(from, { text: '👤 Masukkan username baru (huruf/angka/underscore):' });
      return;
    }

    if (text === '.delete' && (role === 'Owner' || role === 'Reseller')) {
      botStates.set(from, { step: 'delete_username' });
      await botSock.sendMessage(from, { text: '❌ Masukkan username yang mau dihapus:' });
      return;
    }

    if (text === '.addreseller' && role === 'Owner') {
      botStates.set(from, { step: 'add_reseller' });
      await botSock.sendMessage(from, { text: '👑 Masukkan nomor WA reseller (08xx):' });
      return;
    }

    if (text === '.delreseller' && role === 'Owner') {
      botStates.set(from, { step: 'del_reseller' });
      await botSock.sendMessage(from, { text: '🗑️ Masukkan nomor WA reseller yang mau dihapus:' });
      return;
    }

    if (state) {
      if (state.step === 'input_username') {
        const uname = text.toLowerCase();
        if (!/^[a-z0-9_]+$/.test(uname)) {
          await botSock.sendMessage(from, { text: '⚠️ Username hanya huruf, angka, underscore.' });
          return;
        }
        if (db.users && db.users[uname]) {
          await botSock.sendMessage(from, { text: '⚠️ Username sudah ada.' });
          return;
        }
        state.username = uname;
        state.step = 'input_status';
        await botSock.sendMessage(from, { text: 'Pilih status: User / VIP / Reseller / Owner' });
        return;
      }

      if (state.step === 'input_status') {
        const status = text.trim();
        if (!['User', 'VIP', 'Reseller', 'Owner'].includes(status)) {
          await botSock.sendMessage(from, { text: '⚠️ Status tidak valid.' });
          return;
        }
        state.status = status;
        state.step = 'input_limit';
        await botSock.sendMessage(from, { text: 'Masukkan limit eksekusi (angka):' });
        return;
      }

      if (state.step === 'input_limit') {
        const limit = parseInt(text, 10);
        if (isNaN(limit) || limit < 0) {
          await botSock.sendMessage(from, { text: '⚠️ Limit harus angka positif.' });
          return;
        }
        const pass = Math.random().toString(36).substring(2, 8);
        if (!db.users) db.users = {};
        db.users[state.username] = {
          username: state.username,
          password: pass,
          status: state.status,
          activeUntil: '9999-12-31',
          limit,
          whatsappSenders: []
        };
        writeDb(db);
        botStates.delete(from);
        await botSock.sendMessage(from, {
          text: `✅ Akun dibuat!\nUsername: ${state.username}\nPassword: ${pass}\nStatus: ${state.status}\nLimit: ${limit}`
        });
        return;
      }

      if (state.step === 'delete_username') {
        const uname = text.toLowerCase();
        if (!db.users || !db.users[uname]) {
          await botSock.sendMessage(from, { text: '⚠️ Username tidak ditemukan.' });
          botStates.delete(from);
          return;
        }
        delete db.users[uname];
        writeDb(db);
        botStates.delete(from);
        await botSock.sendMessage(from, { text: `✅ User ${uname} dihapus.` });
        return;
      }

      if (state.step === 'add_reseller') {
        const num = normalizeNumber(text);
        if (!num) {
          await botSock.sendMessage(from, { text: '⚠️ Nomor tidak valid.' });
          return;
        }
        if (!db.botConfig) db.botConfig = { ownerId: '', resellers: [] };
        if (!db.botConfig.resellers) db.botConfig.resellers = [];
        if (!db.botConfig.resellers.includes(num)) {
          db.botConfig.resellers.push(num);
          writeDb(db);
        }
        botStates.delete(from);
        await botSock.sendMessage(from, { text: `✅ ${num} jadi Reseller.` });
        return;
      }

      if (state.step === 'del_reseller') {
        const num = normalizeNumber(text);
        if (!num) {
          await botSock.sendMessage(from, { text: '⚠️ Nomor tidak valid.' });
          return;
        }
        if (db.botConfig && db.botConfig.resellers) {
          db.botConfig.resellers = db.botConfig.resellers.filter(x => x !== num);
          writeDb(db);
        }
        botStates.delete(from);
        await botSock.sendMessage(from, { text: `✅ ${num} dihapus dari Reseller.` });
        return;
      }
    }
  });
}

module.exports = { startBot };b.users || {};
  const usernames = Object.keys(users);

  if (usernames.length === 0) {
    return bot.sendMessage(chatId, "📭 <b>Database Kosong:</b> Belum ada user terdaftar.", {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [[{ text: "⬅️ Kembali ke Menu", callback_data: "menu_start" }]]
      }
    });
  }

  let listMsg = `<b>👥 DAFTAR OPERATOR REGISTERED (${usernames.length})</b>\n\n`;
  usernames.forEach((uname, index) => {
    const u = users[uname];
    listMsg += `${index + 1}. <b>${u.username.toUpperCase()}</b> [<code>${u.status}</code>]\n`;
    listMsg += `   📅 Exp: <code>${u.activeUntil}</code> | ⚡ Limit: <code>${u.limit}</code>\n`;
    const senders = u.whatsappSenders || [];
    const senderText = senders.length > 0 ? `${senders.length} Senders` : 'None';
    listMsg += `   📱 WA Senders: <code>${senderText}</code>\n\n`;
  });

  bot.sendMessage(chatId, listMsg, {
    parse_mode: 'HTML',
    reply_markup: {
      inline_keyboard: [[{ text: "⬅️ Kembali ke Menu", callback_data: "menu_start" }]]
    }
  });
}

// Callback Query Handler
bot.on('callback_query', async (query) => {
  const chatId = query.message.chat.id;
  const userId = query.from.id;
  const data = query.data;
  const db = readDb();
  const role = getRole(userId, db);

  // Acknowledge the click
  bot.answerCallbackQuery(query.id);

  if (data === "menu_start") {
    // Delete message and resend menu
    bot.deleteMessage(chatId, query.message.message_id).catch(() => { });

    let matchedUsername = '';
    if (db.users) {
      for (const uname in db.users) {
        if (uname === query.from.username?.toLowerCase()) {
          matchedUsername = uname;
          break;
        }
      }
    }
    if (!matchedUsername && role === 'Owner') matchedUsername = 'pepet';

    let welcomeMsg = `<b>⚡ THE EXECUTOR ACCESS PANEL ⚡</b>\n\n`;
    welcomeMsg += `🌐 <b>Sistem Integrasi Gateway WhatsApp</b>\n`;
    welcomeMsg += `───────────────────\n`;
    welcomeMsg += `👤 <b>ID Telegram:</b> <code>${userId}</code>\n`;
    welcomeMsg += `🏷️ <b>Akses Level:</b> <code>${role.toUpperCase()}</code>\n`;
    welcomeMsg += `───────────────────\n`;
    welcomeMsg += `<i>Silakan gunakan tombol menu interaktif di bawah untuk mengelola node dan akun Anda.</i>`;

    bot.sendMessage(chatId, welcomeMsg, {
      parse_mode: 'HTML',
      reply_markup: getMainMenuMarkup(userId, role, matchedUsername)
    });
  }

  else if (data === "menu_info") {
    bot.deleteMessage(chatId, query.message.message_id).catch(() => { });
    sendAccountInfo(chatId, query.from);
  }

  else if (data === "menu_list") {
    bot.deleteMessage(chatId, query.message.message_id).catch(() => { });
    sendUserList(chatId, userId);
  }

  else if (data === "menu_create") {
    if (role !== 'Owner' && role !== 'Reseller') return;
    botStates.set(chatId, { step: 'input_username' });
    bot.sendMessage(chatId, "<b>👤 [CREATE USER] - STEP 1</b>\n\nMasukkan <b>username</b> untuk akun baru:\n<i>(Hanya boleh huruf, angka, dan underscore)</i>", {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [[{ text: "❌ Batal", callback_data: "action_cancel" }]]
      }
    });
  }

  else if (data === "menu_delete") {
    if (role !== 'Owner' && role !== 'Reseller') return;
    botStates.set(chatId, { step: 'delete_username' });
    bot.sendMessage(chatId, "<b>❌ [DELETE USER]</b>\n\nMasukkan <b>username</b> akun yang ingin dihapus:", {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [[{ text: "❌ Batal", callback_data: "action_cancel" }]]
      }
    });
  }

  else if (data === "menu_add_reseller") {
    if (role !== 'Owner') return;
    botStates.set(chatId, { step: 'add_reseller_id' });
    bot.sendMessage(chatId, "<b>👑 [ADD RESELLER]</b>\n\nMasukkan <b>Telegram ID</b> yang ingin dijadikan Reseller:", {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [[{ text: "❌ Batal", callback_data: "action_cancel" }]]
      }
    });
  }

  else if (data === "menu_del_reseller") {
    if (role !== 'Owner') return;
    botStates.set(chatId, { step: 'del_reseller_id' });
    bot.sendMessage(chatId, "<b>🗑️ [REMOVE RESELLER]</b>\n\nMasukkan <b>Telegram ID</b> reseller yang ingin dihapus:", {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [[{ text: "❌ Batal", callback_data: "action_cancel" }]]
      }
    });
  }

  else if (data === "action_cancel") {
    botStates.delete(chatId);
    bot.sendMessage(chatId, "❌ Tindakan dibatalkan.", {
      reply_markup: {
        inline_keyboard: [[{ text: "⬅️ Kembali ke Menu", callback_data: "menu_start" }]]
      }
    });
  }

  // Interactive selection steps
  else if (data.startsWith("status_")) {
    const state = botStates.get(chatId);
    if (!state || state.step !== 'select_status') return;

    state.status = data.split('_')[1];
    state.step = 'select_duration';

    bot.deleteMessage(chatId, query.message.message_id).catch(() => { });
    bot.sendMessage(chatId, `<b>👤 [CREATE USER] - STEP 3</b>\n\nUsername: <code>${state.username}</code>\nRole: <code>${state.status}</code>\n\nPilih <b>durasi aktif</b> akun:`, {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [
          [
            { text: "📅 30 Hari", callback_data: "dur_30" },
            { text: "📅 90 Hari", callback_data: "dur_90" }
          ],
          [
            { text: "📅 365 Hari", callback_data: "dur_365" },
            { text: "♾️ Permanen", callback_data: "dur_inf" }
          ],
          [{ text: "❌ Batal", callback_data: "action_cancel" }]
        ]
      }
    });
  }

  else if (data.startsWith("dur_")) {
    const state = botStates.get(chatId);
    if (!state || state.step !== 'select_duration') return;

    const type = data.split('_')[1];
    let expiryDate = "9999-12-31";

    if (type !== 'inf') {
      const days = parseInt(type, 10);
      const d = new Date();
      d.setDate(d.getDate() + days);
      expiryDate = d.toISOString().split('T')[0];
    }

    state.activeUntil = expiryDate;
    state.step = 'input_limit';

    bot.deleteMessage(chatId, query.message.message_id).catch(() => { });
    bot.sendMessage(chatId, `<b>👤 [CREATE USER] - STEP 4</b>\n\nUsername: <code>${state.username}</code>\nRole: <code>${state.status}</code>\nExp: <code>${state.activeUntil}</code>\n\nMasukkan <b>limit eksekusi</b> untuk akun ini (ketik berupa angka di chat, contoh: <code>100</code>):`, {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [[{ text: "❌ Batal", callback_data: "action_cancel" }]]
      }
    });
  }
});

// Interactive Message Handler (for text inputs)
bot.on('message', (msg) => {
  const chatId = msg.chat.id;
  const text = msg.text ? msg.text.trim() : '';
  const state = botStates.get(chatId);

  if (!state || !text) return;
  if (text.startsWith('/')) return; // Ignore slash commands

  const db = readDb();

  // Create User Process: Input Username
  if (state.step === 'input_username') {
    const username = text.toLowerCase();
    const usernameRegex = /^[a-zA-Z0-9_]+$/;

    if (!usernameRegex.test(username)) {
      return bot.sendMessage(chatId, "⚠️ <b>Format username salah!</b>\nUsername hanya boleh mengandung huruf, angka, dan underscore (_). Silakan coba lagi:", { parse_mode: 'HTML' });
    }

    if (db.users && db.users[username]) {
      return bot.sendMessage(chatId, `⚠️ Username <code>${username}</code> sudah terdaftar. Masukkan username lain:`, { parse_mode: 'HTML' });
    }

    state.username = username;
    state.step = 'select_status';

    bot.sendMessage(chatId, `<b>👤 [CREATE USER] - STEP 2</b>\n\nUsername: <code>${state.username}</code>\n\nPilih <b>status/role</b> di website untuk user ini:`, {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [
          [
            { text: "User", callback_data: "status_User" },
            { text: "VIP", callback_data: "status_VIP" }
          ],
          [
            { text: "Reseller", callback_data: "status_Reseller" },
            { text: "Owner", callback_data: "status_Owner" }
          ],
          [{ text: "❌ Batal", callback_data: "action_cancel" }]
        ]
      }
    });
  }

  // Create User Process: Input Limit
  else if (state.step === 'input_limit') {
    const limit = parseInt(text, 10);
    if (isNaN(limit) || limit < 0) {
      return bot.sendMessage(chatId, "⚠️ <b>Limit tidak valid!</b> Limit harus berupa angka positif. Silakan coba lagi:", { parse_mode: 'HTML' });
    }

    // Save to Database
    if (!db.users) db.users = {};
    if (!db.history) db.history = {};

    const randomPass = Math.random().toString(36).substring(2, 8); // Generate 6-char random password
    db.users[state.username] = {
      username: state.username,
      password: randomPass,
      status: state.status,
      activeUntil: state.activeUntil,
      limit: limit,
      whatsappSenders: []
    };
    db.history[state.username] = [];

    botStates.delete(chatId);

    if (writeDb(db)) {
      const dashboardLink = `${config.DASHBOARD_URL}/dashboard?username=${state.username}`;
      let successMsg = `<b>✅ Akun Berhasil Dibuat!</b>\n\n`;
      successMsg += `👤 <b>Username:</b> <code>${state.username}</code>\n`;
      successMsg += `🔑 <b>Password:</b> <code>${randomPass}</code>\n`;
      successMsg += `🏷️ <b>Website Role:</b> <code>${state.status}</code>\n`;
      successMsg += `📅 <b>Masa Aktif:</b> <code>${state.activeUntil}</code>\n`;
      successMsg += `⚡ <b>Limit Eksekusi:</b> <code>${limit}</code>\n\n`;
      successMsg += `🔗 <b>Tautan Dashboard:</b> <a href="${dashboardLink}">Buka Dashboard</a>`;
      successMsg += `📅 <b>Masa Aktif:</b> <code>${state.activeUntil}</code>\n`;
      successMsg += `⚡ <b>Limit Eksekusi:</b> <code>${limit}</code>\n\n`;
      successMsg += `🔗 <b>Tautan Dashboard:</b> <a href="${dashboardLink}">Buka Dashboard</a>`;

      bot.sendMessage(chatId, successMsg, {
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [[{ text: "⬅️ Kembali ke Menu", callback_data: "menu_start" }]]
        }
      });
    } else {
      bot.sendMessage(chatId, "❌ Gagal menyimpan data ke database. Hubungi developer.");
    }
  }

  // Delete User Process
  else if (state.step === 'delete_username') {
    const username = text.toLowerCase();

    if (!db.users || !db.users[username]) {
      botStates.delete(chatId);
      return bot.sendMessage(chatId, `⚠️ Username <code>${username}</code> tidak ditemukan di database.`, {
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [[{ text: "⬅️ Kembali ke Menu", callback_data: "menu_start" }]] }
      });
    }

    delete db.users[username];
    if (db.history && db.history[username]) {
      delete db.history[username];
    }

    botStates.delete(chatId);

    if (writeDb(db)) {
      bot.sendMessage(chatId, `✅ Akun dengan username <code>${username}</code> berhasil dihapus.`, {
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [[{ text: "⬅️ Kembali ke Menu", callback_data: "menu_start" }]] }
      });
    } else {
      bot.sendMessage(chatId, "❌ Gagal menghapus akun dari database. Hubungi developer.");
    }
  }

  // Add Reseller Process
  else if (state.step === 'add_reseller_id') {
    const resellerId = parseInt(text, 10);
    if (isNaN(resellerId)) {
      return bot.sendMessage(chatId, "⚠️ <b>ID tidak valid!</b> ID harus berupa angka. Coba lagi:", { parse_mode: 'HTML' });
    }

    if (!db.botConfig) db.botConfig = { ownerId: ownerEnvId || 0, resellers: [] };
    if (!db.botConfig.resellers) db.botConfig.resellers = [];

    if (db.botConfig.resellers.includes(resellerId)) {
      botStates.delete(chatId);
      return bot.sendMessage(chatId, `⚠️ Telegram ID <code>${resellerId}</code> sudah terdaftar sebagai Reseller.`, {
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [[{ text: "⬅️ Kembali ke Menu", callback_data: "menu_start" }]] }
      });
    }

    db.botConfig.resellers.push(resellerId);
    botStates.delete(chatId);

    if (writeDb(db)) {
      bot.sendMessage(chatId, `✅ Telegram ID <code>${resellerId}</code> berhasil ditambahkan sebagai Reseller.`, {
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [[{ text: "⬅️ Kembali ke Menu", callback_data: "menu_start" }]] }
      });
    } else {
      bot.sendMessage(chatId, "❌ Gagal menyimpan data ke database. Hubungi developer.");
    }
  }

  // Remove Reseller Process
  else if (state.step === 'del_reseller_id') {
    const resellerId = parseInt(text, 10);
    if (isNaN(resellerId)) {
      return bot.sendMessage(chatId, "⚠️ <b>ID tidak valid!</b> ID harus berupa angka. Coba lagi:", { parse_mode: 'HTML' });
    }

    if (!db.botConfig || !db.botConfig.resellers || !db.botConfig.resellers.includes(resellerId)) {
      botStates.delete(chatId);
      return bot.sendMessage(chatId, `⚠️ Telegram ID <code>${resellerId}</code> tidak terdaftar sebagai Reseller.`, {
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [[{ text: "⬅️ Kembali ke Menu", callback_data: "menu_start" }]] }
      });
    }

    db.botConfig.resellers = db.botConfig.resellers.filter(id => id !== resellerId);
    botStates.delete(chatId);

    if (writeDb(db)) {
      bot.sendMessage(chatId, `✅ Telegram ID <code>${resellerId}</code> berhasil dihapus dari daftar Reseller.`, {
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [[{ text: "⬅️ Kembali ke Menu", callback_data: "menu_start" }]] }
      });
    } else {
      bot.sendMessage(chatId, "❌ Gagal menyimpan data ke database. Hubungi developer.");
    }
  }
});

// Original Slash Commands (kept as fallback compatibility)
bot.onText(/^\/createuser(?:\s+(.+))?$/, (msg, match) => {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const db = readDb();
  const role = getRole(userId, db);

  if (role !== 'Owner' && role !== 'Reseller') return;

  const argsString = match[1];
  if (!argsString) return;

  const args = argsString.trim().split(/\s+/);
  if (args.length < 4) return;

  const [usernameInput, statusInput, activeUntil, limitInput] = args;
  const username = usernameInput.toLowerCase().trim();
  const limit = parseInt(limitInput, 10);

  if (!db.users) db.users = {};
  const randomPass = Math.random().toString(36).substring(2, 8);
  db.users[username] = {
    username,
    password: randomPass,
    status: statusInput,
    activeUntil,
    limit,
    whatsappSenders: []
  };
  writeDb(db);
});

bot.onText(/^\/deleteuser(?:\s+(.+))?$/, (msg, match) => {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const db = readDb();
  const role = getRole(userId, db);
  if (role !== 'Owner' && role !== 'Reseller') return;

  const usernameInput = match[1];
  if (!usernameInput) return;
  const username = usernameInput.trim().toLowerCase();

  if (db.users && db.users[username]) {
    delete db.users[username];
    writeDb(db);
  }
});

bot.onText(/^\/listusers/, (msg) => {
  sendUserList(msg.chat.id, msg.from.id);
});

bot.onText(/^\/addreseller(?:\s+(.+))?$/, (msg, match) => {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const db = readDb();
  if (getRole(userId, db) !== 'Owner') return;

  const resellerIdInput = match[1];
  if (!resellerIdInput) return;
  const resellerId = parseInt(resellerIdInput.trim(), 10);

  if (!db.botConfig) db.botConfig = { ownerId: ownerEnvId || 0, resellers: [] };
  if (!db.botConfig.resellers) db.botConfig.resellers = [];
  if (!db.botConfig.resellers.includes(resellerId)) {
    db.botConfig.resellers.push(resellerId);
    writeDb(db);
  }
});

bot.onText(/^\/removereseller(?:\s+(.+))?$/, (msg, match) => {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const db = readDb();
  if (getRole(userId, db) !== 'Owner') return;

  const resellerIdInput = match[1];
  if (!resellerIdInput) return;
  const resellerId = parseInt(resellerIdInput.trim(), 10);

  if (db.botConfig && db.botConfig.resellers) {
    db.botConfig.resellers = db.botConfig.resellers.filter(id => id !== resellerId);
    writeDb(db);
  }
});

// Handle creds.json Document Uploads
bot.on('document', async (msg) => {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const doc = msg.document;

  if (doc.file_name !== 'creds.json') {
    return; // Ignore files that are not creds.json
  }

  // Find matching user in database by Telegram username
  const db = readDb();
  let username = null;
  if (db.users) {
    for (const uname in db.users) {
      if (uname === msg.from.username?.toLowerCase() || uname === msg.chat.username?.toLowerCase()) {
        username = uname;
        break;
      }
    }
  }

  const role = getRole(userId, db);
  if (!username && role === 'Owner') {
    username = config.DEFAULT_OWNER_USERNAME || 'pepet';
  }

  if (!username) {
    return bot.sendMessage(chatId, "⚠️ <b>Akses Ditolak!</b> Akun Telegram Anda belum terintegrasi dengan akun operator manapun di website. Silakan hubungi Owner.");
  }

  try {
    bot.sendMessage(chatId, "⏳ <b>Memproses file creds.json...</b>", { parse_mode: 'HTML' });

    // Download document content via bot stream
    const fileStream = bot.getFileStream(doc.file_id);
    let fileContent = '';
    for await (const chunk of fileStream) {
      fileContent += chunk;
    }

    const creds = JSON.parse(fileContent);
    if (!creds.me || !creds.me.id) {
      return bot.sendMessage(chatId, "❌ <b>Format Salah!</b> File creds.json yang Anda kirim tidak mengandung kredensial WhatsApp yang valid.");
    }

    // Extract cleaner telephone number (e.g. 62812345678@s.whatsapp.net)
    const jid = creds.me.id;
    const cleanNumber = jid.split(':')[0].split('@')[0].replace(/[^0-9]/g, '');

    if (!cleanNumber) {
      return bot.sendMessage(chatId, "❌ Gagal mengidentifikasi nomor WhatsApp dari kredensial.");
    }

    // Prepare session path
    const sessionsDir = path.join(__dirname, 'sessions');
    if (!fs.existsSync(sessionsDir)) {
      fs.mkdirSync(sessionsDir, { recursive: true });
    }
    const sessionPath = path.join(sessionsDir, cleanNumber);
    if (!fs.existsSync(sessionPath)) {
      fs.mkdirSync(sessionPath, { recursive: true });
    }

    // Write file creds.json
    fs.writeFileSync(path.join(sessionPath, 'creds.json'), JSON.stringify(creds, null, 2), 'utf8');

    // Register into Database as Public Sender (isPublic: true)
    if (!db.users[username].whatsappSenders) {
      db.users[username].whatsappSenders = [];
    }

    const existsIndex = db.users[username].whatsappSenders.findIndex(s => s.number === cleanNumber);
    if (existsIndex > -1) {
      db.users[username].whatsappSenders[existsIndex].isPublic = true;
    } else {
      db.users[username].whatsappSenders.push({
        number: cleanNumber,
        linked: false,
        isPublic: true, // Automatically set as Public Sender!
        connectedAt: new Date().toISOString().replace('T', ' ').substring(0, 16)
      });
    }

    writeDb(db);

    // Call REST endpoint on index.js to trigger connection init
    const port = config.WA_SERVER_PORT || 3000;
    try {
      const res = await fetch(`http://localhost:${port}/api/senders/connect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, number: cleanNumber })
      });
      
      if (res.ok) {
        bot.sendMessage(chatId, `✅ <b>Session WhatsApp Berhasil Diunggah!</b>\n\n📱 Nomor: <code>${cleanNumber}</code>\n🌍 Status: <b>Public Sender (Aktif & Online)</b>\n\n<i>Sistem backend sedang menginisialisasi koneksi dengan server WhatsApp...</i>`, { parse_mode: 'HTML' });
      } else {
        bot.sendMessage(chatId, `⚠️ Kredensial disimpan, namun server gagal memicu koneksi otomatis. Silakan periksa dashboard.`);
      }
    } catch (fetchErr) {
      console.error(fetchErr);
      bot.sendMessage(chatId, `⚠️ Kredensial berhasil disimpan, namun gagal memicu inisialisasi koneksi otomatis (Server backend offline/tidak merespons).`);
    }

  } catch (err) {
    console.error(err);
    bot.sendMessage(chatId, `❌ <b>Gagal memproses file:</b> ${err.message}`);
  }
});

// Error handling for polling errors
bot.on('polling_error', (error) => {
  console.error("⚠️ Telegram Bot Polling Error:", error.message || error);
});

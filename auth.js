const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { promisify } = require('util');

const scrypt = promisify(crypto.scrypt);
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function normalizeLogin(value) {
  return String(value ?? '').trim().toLowerCase().normalize('NFC');
}

function cleanLogin(value) {
  return String(value ?? '').trim();
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(password, salt, 64);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

async function verifyPassword(password, encoded) {
  const parts = String(encoded || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const salt = Buffer.from(parts[1], 'base64');
  const expected = Buffer.from(parts[2], 'base64');
  if (!salt.length || !expected.length || expected.length > 128) return false;
  const actual = await scrypt(password, salt, expected.length);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function makeError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

class AuthStore {
  constructor({ accountsFile, hostConfigFile }) {
    this.accountsFile = accountsFile;
    this.hostConfigFile = hostConfigFile;
    this.data = this.loadData();
    this.hostConfig = this.loadHostConfig();
    this.registrationQueue = Promise.resolve();
    this.db = null;
    this.persistPromise = null;
    this.persistDirty = false;
    this.writeError = null;
  }

  parseData(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const accounts = (Array.isArray(source.accounts) ? source.accounts : [])
      .filter((a) => a && typeof a.id === 'string' && typeof a.login === 'string' && typeof a.passwordHash === 'string')
      .map((a) => {
        const login = cleanLogin(a.login);
        return {
          id: a.id.slice(0, 100),
          login,
          loginNormalized: normalizeLogin(login),
          passwordHash: a.passwordHash.slice(0, 500),
          playerId: typeof a.playerId === 'string' ? a.playerId.slice(0, 100) : null,
        };
      });
    const sessions = {};
    const rawSessions = source.sessions && typeof source.sessions === 'object' && !Array.isArray(source.sessions) ? source.sessions : {};
    for (const [key, value] of Object.entries(rawSessions)) {
      if (/^[a-f0-9]{64}$/.test(key) && value && typeof value.accountId === 'string' && Number.isFinite(value.expiresAt)) {
        sessions[key] = { accountId: value.accountId.slice(0, 100), expiresAt: value.expiresAt };
      }
    }
    return { accounts, sessions };
  }

  parseHostConfig(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    return { hostLogin: cleanLogin(source.hostLogin) };
  }

  loadData() {
    try {
      return this.parseData(JSON.parse(fs.readFileSync(this.accountsFile, 'utf8')));
    } catch (e) {
      if (e.code === 'ENOENT') return { accounts: [], sessions: {} };
      throw new Error(`Не удалось прочитать аккаунты: ${e.message}`);
    }
  }

  loadHostConfig() {
    try {
      return this.parseHostConfig(JSON.parse(fs.readFileSync(this.hostConfigFile, 'utf8')));
    } catch (e) {
      if (e.code === 'ENOENT') return { hostLogin: '' };
      throw new Error(`Не удалось прочитать хост-конфиг: ${e.message}`);
    }
  }

  // Загружает общий JSONB-документ из PostgreSQL. Если строки ещё нет,
  // текущие локальные данные переносятся в БД автоматически.
  async init(db) {
    if (!db) return false;
    await db.query(`CREATE TABLE IF NOT EXISTS auth_state (
      id INTEGER PRIMARY KEY,
      data JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    const result = await db.query('SELECT data FROM auth_state WHERE id = 1');
    if (result.rows.length) {
      const raw = typeof result.rows[0].data === 'string' ? JSON.parse(result.rows[0].data) : result.rows[0].data;
      this.data = this.parseData(raw);
      this.hostConfig = this.parseHostConfig(raw);
    }
    this.db = db;
    if (!result.rows.length) await this.persist();
    return true;
  }

  persist() {
    if (!this.db) return Promise.resolve();
    this.persistDirty = true;
    if (this.persistPromise) return this.persistPromise;

    let result;
    const run = async () => {
      try {
        // Изменения, поступившие во время запроса, объединяем со следующим снапшотом.
        while (this.persistDirty) {
          this.persistDirty = false;
          const snapshot = JSON.stringify({
            accounts: this.data.accounts,
            sessions: this.data.sessions,
            hostLogin: this.hostConfig.hostLogin,
          });
          await this.db.query(
            `INSERT INTO auth_state (id, data, updated_at) VALUES (1, $1::jsonb, NOW())
             ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
            [snapshot]
          );
        }
      } catch (e) {
        this.persistDirty = true;
        this.writeError = e;
        console.error(`Не удалось сохранить auth в PostgreSQL: ${e.message}`);
        throw e;
      } finally {
        if (this.persistPromise === result) this.persistPromise = null;
      }
    };

    // Запуск в microtask гарантирует, что result назначен до выхода из finally.
    result = Promise.resolve().then(run);
    this.persistPromise = result;
    // saveData иногда вызывается без await — ошибка всё равно должна быть обработана.
    result.catch(() => {});
    return result;
  }

  async flush() {
    while (this.persistPromise) {
      const pending = this.persistPromise;
      await pending.catch(() => {});
      if (this.persistPromise === pending) break;
    }
    if (this.writeError) {
      const error = this.writeError;
      this.writeError = null;
      throw error;
    }
  }

  queueSave() {
    try {
      const result = this.saveData();
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch (e) {
      console.error(`Не удалось сохранить auth: ${e.message}`);
    }
  }

  saveData() {
    if (this.db) return this.persist();
    fs.mkdirSync(path.dirname(this.accountsFile), { recursive: true });
    fs.writeFileSync(this.accountsFile, JSON.stringify(this.data, null, 2));
    return Promise.resolve();
  }

  saveHostConfig() {
    if (this.db) return this.persist();
    fs.mkdirSync(path.dirname(this.hostConfigFile), { recursive: true });
    // В Git попадает только логин, никогда пароль, хеш или токен сессии.
    fs.writeFileSync(this.hostConfigFile, JSON.stringify({ hostLogin: this.hostConfig.hostLogin }, null, 2));
    return Promise.resolve();
  }

  listAccounts() {
    return this.data.accounts;
  }

  findById(id) {
    return this.data.accounts.find((a) => a.id === id) || null;
  }

  findByLogin(login) {
    const normalized = normalizeLogin(login);
    if (!normalized) return null;
    return this.data.accounts.find((a) => a.loginNormalized === normalized) || null;
  }

  register(login, password) {
    const run = async () => {
      const clean = cleanLogin(login);
      const normalized = normalizeLogin(clean);
      if (clean.length < 3 || clean.length > 40 || !/^[\p{L}\p{N}_.-]+$/u.test(clean)) {
        throw makeError('INVALID_LOGIN', 'Логин: 3–40 символов, буквы, цифры, точка, дефис или подчёркивание');
      }
      if (typeof password !== 'string' || password.length < 8 || password.length > 200) {
        throw makeError('INVALID_PASSWORD', 'Пароль должен содержать от 8 до 200 символов');
      }
      if (this.findByLogin(clean)) throw makeError('LOGIN_TAKEN', 'Такой логин уже зарегистрирован');
      const isFirst = this.data.accounts.length === 0;
      const passwordHash = await hashPassword(password);
      // Повторная проверка после await защищает и от внешних изменений хранилища.
      if (this.findByLogin(clean)) throw makeError('LOGIN_TAKEN', 'Такой логин уже зарегистрирован');
      const account = { id: crypto.randomUUID(), login: clean, loginNormalized: normalized, passwordHash, playerId: null };
      this.data.accounts.push(account);
      try {
        this.saveData();
        await this.flush();
      } catch (e) {
        const index = this.data.accounts.indexOf(account);
        if (index !== -1) this.data.accounts.splice(index, 1);
        throw e;
      }
      return { account, isFirst };
    };
    const result = this.registrationQueue.then(run, run);
    this.registrationQueue = result.catch(() => {});
    return result;
  }

  async verify(login, password) {
    const account = this.findByLogin(login);
    if (!account || typeof password !== 'string' || password.length > 200) return null;
    const valid = await verifyPassword(password, account.passwordHash);
    return valid ? account : null;
  }

  createSession(accountId) {
    if (!this.findById(accountId)) throw makeError('NO_ACCOUNT', 'Аккаунт не найден');
    const token = crypto.randomBytes(32).toString('hex');
    this.data.sessions[hashToken(token)] = {
      accountId,
      expiresAt: Date.now() + SESSION_TTL_MS,
    };
    this.queueSave();
    return token;
  }

  sessionHash(token) {
    return hashToken(token);
  }

  isSessionValid(accountId, sessionHash) {
    const session = this.data.sessions[sessionHash];
    if (!session || session.accountId !== accountId) return false;
    if (!Number.isFinite(session.expiresAt) || session.expiresAt <= Date.now()) {
      delete this.data.sessions[sessionHash];
      this.queueSave();
      return false;
    }
    return true;
  }

  accountForToken(token) {
    if (typeof token !== 'string' || !token) return null;
    const key = hashToken(token);
    const session = this.data.sessions[key];
    if (!session) return null;
    const account = this.findById(session.accountId);
    if (!account || !Number.isFinite(session.expiresAt) || session.expiresAt <= Date.now()) {
      delete this.data.sessions[key];
      this.queueSave();
      return null;
    }
    return account;
  }

  removeSessionHash(sessionHash) {
    if (!sessionHash || !this.data.sessions[sessionHash]) return;
    delete this.data.sessions[sessionHash];
    this.saveData();
  }

  removeSession(token) {
    if (typeof token !== 'string' || !token) return;
    this.removeSessionHash(hashToken(token));
  }

  get hostLogin() {
    return this.hostConfig.hostLogin;
  }

  setHostLogin(login) {
    this.hostConfig.hostLogin = cleanLogin(login);
    this.saveHostConfig();
  }
}

module.exports = { AuthStore, normalizeLogin };

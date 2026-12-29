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
  }

  loadData() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.accountsFile, 'utf8'));
      const accounts = (Array.isArray(raw.accounts) ? raw.accounts : [])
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
      const rawSessions = raw.sessions && typeof raw.sessions === 'object' && !Array.isArray(raw.sessions) ? raw.sessions : {};
      for (const [key, value] of Object.entries(rawSessions)) {
        if (/^[a-f0-9]{64}$/.test(key) && value && typeof value.accountId === 'string' && Number.isFinite(value.expiresAt)) {
          sessions[key] = { accountId: value.accountId.slice(0, 100), expiresAt: value.expiresAt };
        }
      }
      return { accounts, sessions };
    } catch (e) {
      if (e.code === 'ENOENT') return { accounts: [], sessions: {} };
      throw new Error(`Не удалось прочитать аккаунты: ${e.message}`);
    }
  }

  loadHostConfig() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.hostConfigFile, 'utf8'));
      return { hostLogin: cleanLogin(raw && raw.hostLogin) };
    } catch (e) {
      if (e.code === 'ENOENT') return { hostLogin: '' };
      throw new Error(`Не удалось прочитать хост-конфиг: ${e.message}`);
    }
  }

  saveData() {
    fs.mkdirSync(path.dirname(this.accountsFile), { recursive: true });
    fs.writeFileSync(this.accountsFile, JSON.stringify(this.data, null, 2));
  }

  saveHostConfig() {
    fs.mkdirSync(path.dirname(this.hostConfigFile), { recursive: true });
    // В Git попадает только логин, никогда пароль, хеш или токен сессии.
    fs.writeFileSync(this.hostConfigFile, JSON.stringify({ hostLogin: this.hostConfig.hostLogin }, null, 2));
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
      this.saveData();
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
    this.saveData();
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
      this.saveData();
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
      this.saveData();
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

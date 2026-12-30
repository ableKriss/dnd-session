const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { AuthStore } = require('../auth.js');

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-auth-test-'));
  return {
    dir,
    store: new AuthStore({
      accountsFile: path.join(dir, 'accounts.json'),
      hostConfigFile: path.join(dir, 'host.json'),
    }),
  };
}

function fakeDb(delayMs = 0) {
  const rows = new Map();
  let writes = 0;
  return {
    rows,
    get writes() { return writes; },
    async query(sql, params) {
      if (sql.includes('CREATE TABLE')) return { rows: [] };
      if (sql.includes('SELECT data FROM auth_state')) {
        return { rows: rows.has(1) ? [{ data: rows.get(1) }] : [] };
      }
      if (sql.includes('INSERT INTO auth_state')) {
        writes += 1;
        if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
        rows.set(1, JSON.parse(params[0]));
        return { rows: [] };
      }
      throw new Error('Unexpected SQL: ' + sql);
    },
  };
}

(async () => {
  {
    const { dir, store } = tempStore();
    const results = await Promise.allSettled([
      store.register('same-login', 'password123'),
      store.register('same-login', 'password123'),
    ]);
    assert.strictEqual(results.filter((r) => r.status === 'fulfilled').length, 1, 'один concurrent register должен succeed');
    assert.strictEqual(results.filter((r) => r.status === 'rejected').length, 1, 'дубликат должен быть отклонён');
    assert.strictEqual(store.listAccounts().length, 1, 'дубликатов в хранилище нет');
    fs.rmSync(dir, { recursive: true, force: true });
  }

  {
    const { dir, store } = tempStore();
    const [first, second] = await Promise.all([
      store.register('first', 'password123'),
      store.register('second', 'password123'),
    ]);
    assert(first.isFirst && !second.isFirst, 'только первый в очереди аккаунт получает isFirst');
    assert.strictEqual(store.listAccounts().length, 2);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  {
    const { dir, store } = tempStore();
    const longLogin = 'a'.repeat(41);
    await assert.rejects(store.register(longLogin, 'password123'), /Логин/);
    assert.strictEqual(store.findByLogin(longLogin), null, 'длинный логин не обрезается и не находится в хранилище');
    const { account } = await store.register('normal', 'password123');
    const token = store.createSession(account.id);
    const hash = store.sessionHash(token);
    assert(store.isSessionValid(account.id, hash), 'свежая сессия валидна');
    store.data.sessions[hash].expiresAt = Date.now() - 1;
    assert(!store.isSessionValid(account.id, hash), 'истёкшая сессия недействительна');
    assert.strictEqual(store.accountForToken(token), null, 'истёкший токен не восстанавливается');
    fs.rmSync(dir, { recursive: true, force: true });
  }

  {
    const { dir, store } = tempStore();
    // toLowerCase() может увеличить длину строки (İ → i + combining dot).
    const login = 'İ'.repeat(21);
    const { account } = await store.register(login, 'password123');
    assert.strictEqual(store.findByLogin(login).id, account.id, 'Unicode-логин находится без обрезки');
    assert.strictEqual((await store.verify(login, 'password123')).id, account.id, 'Unicode-логин проходит verify');
    await assert.rejects(store.register(login, 'password123'), /уже зарегистрирован/, 'Unicode-дубликат отклоняется');
    store.setHostLogin(login);
    const reloaded = new AuthStore({
      accountsFile: path.join(dir, 'accounts.json'),
      hostConfigFile: path.join(dir, 'host.json'),
    });
    assert.strictEqual(reloaded.hostLogin, login, 'хост-логин не обрезается');
    assert.strictEqual(reloaded.findByLogin(login).id, account.id, 'Unicode-логин восстанавливается после перезагрузки');
    fs.rmSync(dir, { recursive: true, force: true });
  }

  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-auth-db-test-'));
    const db = fakeDb();
    const store = new AuthStore({
      accountsFile: path.join(dir, 'accounts.json'),
      hostConfigFile: path.join(dir, 'host.json'),
    });
    assert.strictEqual(await store.init(db), true);
    const { account } = await store.register('db-user', 'password123');
    const writesBeforeSession = db.writes;
    const token = store.createSession(account.id);
    store.setHostLogin(account.login);
    await store.flush();
    assert.strictEqual(db.writes - writesBeforeSession, 1, 'изменения сессии и хоста объединяются в одну запись');

    const reloaded = new AuthStore({
      accountsFile: path.join(dir, 'missing-accounts.json'),
      hostConfigFile: path.join(dir, 'missing-host.json'),
    });
    await reloaded.init(db);
    assert.strictEqual(reloaded.findByLogin('db-user').id, account.id, 'аккаунт читается из DB');
    assert.strictEqual(reloaded.accountForToken(token).id, account.id, 'сессия читается из DB');
    assert.strictEqual(reloaded.hostLogin, 'db-user', 'hostLogin читается из DB');

    reloaded.removeSession(token);
    await reloaded.flush();
    const afterLogout = new AuthStore({
      accountsFile: path.join(dir, 'after-logout-accounts.json'),
      hostConfigFile: path.join(dir, 'after-logout-host.json'),
    });
    await afterLogout.init(db);
    assert.strictEqual(afterLogout.accountForToken(token), null, 'logout сохраняется в DB');
    fs.rmSync(dir, { recursive: true, force: true });
  }

  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dnd-auth-db-delay-test-'));
    const db = fakeDb(5);
    const store = new AuthStore({
      accountsFile: path.join(dir, 'accounts.json'),
      hostConfigFile: path.join(dir, 'host.json'),
    });
    await store.init(db);
    const { account } = await store.register('delayed-user', 'password123');
    const token = store.createSession(account.id);
    // Даем первому запросу начать выполняться, затем меняем данные во время него.
    await new Promise((resolve) => setTimeout(resolve, 0));
    store.setHostLogin(account.login);
    await store.flush();

    const reloaded = new AuthStore({
      accountsFile: path.join(dir, 'missing-accounts.json'),
      hostConfigFile: path.join(dir, 'missing-host.json'),
    });
    await reloaded.init(db);
    assert(reloaded.accountForToken(token), 'flush ждёт запись, начатую до нового изменения');
    assert.strictEqual(reloaded.hostLogin, account.login, 'изменение во время записи сохраняется');
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('✓ Auth regression: registration race, Unicode logins, login length, session TTL and DB persistence passed');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

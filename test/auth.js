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

  console.log('✓ Auth regression: registration race, Unicode logins, login length and session TTL passed');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

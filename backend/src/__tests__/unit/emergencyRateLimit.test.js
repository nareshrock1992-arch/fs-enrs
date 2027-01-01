import { describe, it, expect, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';

// W0 PR-A review round 3: the emergency request budget is counted per service, so a call flood against one
// service (any tenant) cannot use up the budget every other ENS / ERS service needs. All Lua calls share the
// FreeSWITCH address, so a per-address budget would be shared by every tenant.
const { emergencyRateLimit, emergencyKey } = await import('../../middleware/internalAuth.js');

const env = process.env.NODE_ENV;
afterEach(() => { process.env.NODE_ENV = env; });

describe('emergencyKey', () => {
  const k = (path, body = {}, q = {}) => emergencyKey({ ip: '10.0.0.5', path, body, query: q });
  it('names the address, the product and the service', () => {
    expect(k('/ers/incidents', { configuration_id: 7 })).toBe('10.0.0.5|ers|7');
    expect(k('/ens/lookup', {}, { number: '2222' })).toBe('10.0.0.5|ens|2222');
    expect(k('/ens/verify-pin', { trigger_number: '2001' })).toBe('10.0.0.5|ens|2001');   // dial-in ENS sends only this
    expect(k('/ens/campaign/start', { trigger_number: '2001' })).not.toBe(k('/ens/campaign/start', { trigger_number: '2002' }));
    expect(k('/ers/incidents', { configuration_id: 7 })).not.toBe(k('/ers/incidents', { configuration_id: 8 }));
    expect(k('/ens/verify-pin', { configuration_id: 7 })).not.toBe(k('/ers/incidents', { configuration_id: 7 }));
  });
});

describe('emergencyRateLimit', () => {
  it('a flood on one service does not refuse another service', async () => {
    process.env.NODE_ENV = 'development';               // the limiter is skipped under NODE_ENV=test
    const app = express();
    app.use(express.json());
    app.use('/i', emergencyRateLimit, (req, res) => res.sendStatus(200));
    const hit = (id) => request(app).post('/i/ers/incidents').send({ configuration_id: id });
    for (let i = 0; i < 300; i++) await hit(101);
    expect((await hit(101)).status).toBe(429);           // the flooded service is limited …
    expect((await hit(102)).status).toBe(200);           // … every other service is not
  }, 60_000);

  it('ENS phone triggers (trigger_number only) are limited per trigger number', async () => {
    process.env.NODE_ENV = 'development';
    const app = express();
    app.use(express.json());
    app.use('/i', emergencyRateLimit, (req, res) => res.sendStatus(200));
    const hit = (path, n) => request(app).post(`/i/ens/${path}`).send({ trigger_number: n });
    for (let i = 0; i < 300; i++) await hit('verify-pin', '72001');
    expect((await hit('verify-pin', '72001')).status).toBe(429);
    expect((await hit('verify-pin', '72002')).status).toBe(200);
    expect((await hit('campaign/start', '73003')).status).toBe(200);
  }, 60_000);
});

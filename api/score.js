const crypto = require('crypto');

function getRedisConfig() {
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
  if (!url || !token) throw new Error('Redis env vars are not configured');
  return { url: url.replace(/\/$/, ''), token };
}

async function redisPipeline(commands) {
  const { url, token } = getRedisConfig();
  const res = await fetch(`${url}/pipeline`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(commands)
  });
  if (!res.ok) throw new Error(`Redis HTTP ${res.status}`);
  const data = await res.json();
  if (Array.isArray(data) && data.some(x => x && x.error)) {
    throw new Error('Redis command error');
  }
  return data;
}

function verifyInitData(initData, botToken) {
  if (!initData || !botToken) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;

  params.delete('hash');
  params.delete('signature');

  const entries = [...params.entries()].sort(([a], [b]) => a.localeCompare(b));
  const dataCheckString = entries.map(([k, v]) => `${k}=${v}`).join('\n');

  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const calcHash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');

  if (calcHash.length !== hash.length) return null;
  const ok = crypto.timingSafeEqual(Buffer.from(calcHash), Buffer.from(hash));
  if (!ok) return null;

  let user = {};
  try { user = JSON.parse(params.get('user') || '{}'); } catch (e) {}
  if (!user.id) return null;

  const name = ([user.first_name, user.last_name].filter(Boolean).join(' ')
    || (user.username ? '@' + user.username : 'Игрок')).slice(0, 32);

  return { id: String(user.id), name };
}

function todayMoscow() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow' }).format(new Date());
}

module.exports = async function handler(req, res) {
  try {
    const botToken = process.env.BOT_TOKEN;

    if (req.method === 'GET') {
      const initData = req.query.initData || '';
      const period = req.query.period === 'all' ? 'all' : 'day';
      const me = verifyInitData(initData, botToken);
      if (!me) return res.status(401).json({ error: 'Invalid initData' });

      const date = todayMoscow();
      const dayKey = `lb:day:${date}`;
      const lbKey = period === 'all' ? 'lb:all' : dayKey;

      const resp = await redisPipeline([
        ['ZREVRANGE', lbKey, 0, 19, 'WITHSCORES'],
        ['ZSCORE', dayKey, me.id],
        ['ZSCORE', 'lb:all', me.id]
      ]);

      const arr = (resp[0] && resp[0].result) || [];
      const entries = [];
      for (let i = 0; i < arr.length; i += 2) {
        entries.push({ id: String(arr[i]), score: Number(arr[i + 1]) || 0 });
      }

      if (entries.length > 0) {
        const nameResp = await redisPipeline(entries.map(e => ['GET', `u:${e.id}`]));
        entries.forEach((e, i) => {
          e.name = (nameResp[i] && nameResp[i].result) || 'Игрок';
        });
      }

      const scoreToday = resp[1] && resp[1].result !== null ? Number(resp[1].result) : null;
      const scoreAll = resp[2] && resp[2].result !== null ? Number(resp[2].result) : 0;

      return res.status(200).json({
        date,
        period,
        leaderboard: entries,
        me: {
          id: me.id,
          name: me.name,
          playedToday: scoreToday !== null,
          scoreToday,
          scoreAll
        }
      });
    }

    if (req.method === 'POST') {
      const { initData, score } = req.body || {};
      const me = verifyInitData(initData, botToken);
      if (!me) return res.status(401).json({ error: 'Invalid initData' });

      const cleanScore = Math.max(0, Math.min(100, Math.round(Number(score) || 0)));
      const date = todayMoscow();
      const dayKey = `lb:day:${date}`;

      const addResp = await redisPipeline([
        ['ZADD', dayKey, 'NX', cleanScore, me.id]
      ]);
      const added = Number(addResp[0] && addResp[0].result);

      if (!added) {
        const curResp = await redisPipeline([['ZSCORE', dayKey, me.id]]);
        const existingScore = curResp[0] && curResp[0].result !== null
          ? Number(curResp[0].result)
          : null;
        return res.status(200).json({
          counted: false,
          reason: 'already_played',
          existingScore
        });
      }

      const rest = await redisPipeline([
        ['SET', `u:${me.id}`, me.name, 'EX', 60 * 60 * 24 * 90],
        ['EXPIRE', dayKey, 60 * 60 * 24 * 7],
        ['ZINCRBY', 'lb:all', cleanScore, me.id]
      ]);

      const scoreAll = Number(rest[2] && rest[2].result) || cleanScore;

      return res.status(200).json({
        counted: true,
        score: cleanScore,
        scoreAll
      });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Server error' });
  }
};

import { Redis } from "@upstash/redis";

const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL || "").trim(),
  token: process.env.UPSTASH_REDIS_REST_TOKEN || "").trim(),
});

function getUtcDateKey(date = new Date()) {
  return date.toISOString().slice(0, 10); // Reset 00:00 UTC
}

function formatComma(num) {
  return Number(num).toLocaleString("en-US");
}

function formatRankPos(pos) {
  return pos < 10 ? `0${pos}` : `${pos}`;
}

function extractFirstToken(rawQuery) {
  if (!rawQuery) return "";
  const cleaned = String(rawQuery).trim();
  if (!cleaned) return "";
  return cleaned.split(/\s+/)[0]; // Solo lo primero antes del espacio
}

export default async function handler(req, res) {
  res.setHeader("Content-Type", "text/plain; charset=utf-8");

  const action = (req.query.action || "").toLowerCase();
  const user = (req.query.user || "Usuario").trim();

  try {
    // ==========================================
    // 1. VOTAR: ! [Nombre]
    // ==========================================
    if (action === "vote") {
      const targetRaw = extractFirstToken(req.query.raw || "");
      if (!targetRaw) {
        return res.status(200).send(`Debes escribir un nombre. Ej: ! Gianluca @${user}`);
      }

      const now = Date.now();
      const utcDay = getUtcDateKey(new Date(now));
      const userDayKey = `daily:${utcDay}:${user.toLowerCase()}`;

      // Chequear límite de 24 votos por cuenta (reset 00:00 UTC)
      const usedToday = Number((await redis.get(userDayKey)) || 0);
      if (usedToday >= 24) {
        return res
          .status(200)
          .send(`You can vote only 24 times per day. Please try again tomorrow! @${user}`);
      }

      const normKey = targetRaw.toLowerCase();
      const metaKey = `candidate:${normKey}`;
      const candidate = await redis.get(metaKey);

      // Chequear cooldown de 60 segundos por nombre individual
      if (candidate && candidate.lastVotedAt) {
        const elapsedSec = Math.floor((now - candidate.lastVotedAt) / 1000);
        if (elapsedSec < 60) {
          const remaining = Math.max(1, 60 - elapsedSec);
          if (
            candidate.lastVoter &&
            candidate.lastVoter.toLowerCase() === user.toLowerCase()
          ) {
            return res.status(200).send(`Voting cannot be done consecutively. @${user}`);
          } else {
            return res
              .status(200)
              .send(
                `Someone else has already voted. Please try again in ${remaining} seconds! @${user}`
              );
          }
        }
      }

      // Sumar voto en Sorted Set (para el ranking rápido) y guardar metadatos
      const newTotal = await redis.zincrby("ranking:votes", 1, normKey);

      await redis.set(metaKey, {
        displayName: targetRaw,
        lastVotedAt: now,
        lastVoter: user,
      });

      // Sumar al contador diario del usuario (expira en 48h para limpiar basura)
      const newDaily = await redis.incr(userDayKey);
      if (newDaily === 1) {
        await redis.expire(userDayKey, 172800);
      }

      return res
        .status(200)
        .send(
          `Voted for [ ${targetRaw} ]. ${formatComma(newTotal)} total votes. @${user}`
        );
    }

    // ==========================================
    // 2. RANKING INDIVIDUAL: !rank [Nombre]
    // ==========================================
    if (action === "rank") {
      const targetRaw = extractFirstToken(req.query.target || "");
      if (!targetRaw) {
        return res.status(200).send(`Uso: !rank Nombre @${user}`);
      }

      const normKey = targetRaw.toLowerCase();
      const rankZeroBased = await redis.zrevrank("ranking:votes", normKey);
      const score = await redis.zscore("ranking:votes", normKey);

      if (rankZeroBased === null || score === null) {
        return res
          .status(200)
          .send(`[ ${targetRaw} ] Voting ranking is #-- with a total of 0 votes. @${user}`);
      }

      const rankPos = rankZeroBased + 1;
      return res
        .status(200)
        .send(
          `[ ${targetRaw} ] Voting ranking is #${rankPos} with a total of ${formatComma(score)} votes. @${user}`
        );
    }

    // ==========================================
    // 3. TOP DE VOTOS: !votes [numero]
    // ==========================================
    if (action === "votes") {
      const startRaw = parseInt(req.query.start, 10);
      const start = Number.isNaN(startRaw) || startRaw < 1 ? 1 : startRaw;
      const end = start + 10; // Ej: !votes 4 -> del #04 al #14

      // Traer rango de Redis (indices base 0)
      const rawRange = await redis.zrange("ranking:votes", start - 1, end - 1, {
        rev: true,
        withScores: true,
      });

      if (!rawRange || rawRange.length === 0) {
        return res
          .status(200)
          .send(`VOTING RANKING: No entries found from #${formatRankPos(start)}.`);
      }

      // rawRange viene como [member1, score1, member2, score2, ...]
      const items = [];
      for (let i = 0; i < rawRange.length; i += 2) {
        const normKey = rawRange[i];
        const votes = Number(rawRange[i + 1]);
        const meta = await redis.get(`candidate:${normKey}`);
        const displayName = meta?.displayName || normKey;
        items.push({ displayName, votes });
      }

      const formattedParts = items.map((item, idx) => {
        const pos = start + idx;
        const base = `#${formatRankPos(pos)} ${item.displayName}`;
        if (idx === 0) {
          return `${base} (${formatComma(item.votes)})`;
        }
        return base;
      });

      return res.status(200).send(`VOTING RANKING: ${formattedParts.join(" ")}`);
    }

    return res.status(200).send("Invalid action.");
  } catch (err) {
    console.error(err);
    return res.status(200).send("Error connecting to voting database.");
  }
}

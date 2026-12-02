import { decidirEscalacao, NOTA_ENCERRAMENTO_ADR022 } from "./escalacaoRegra.js";
import pg from "pg";
import { decidirEnvioWhatsApp, type DecisaoConsentimento, type LinhaConsentimento } from "./consentRegra.js";
import { sqlCasaMarcada, sqlCasasDoNumero, sqlDestinatariosCasa, TABELA_LIGACAO, type CasaDoNumero, type LinhaDestinatarioCasa } from "./casaTelefones.js";
import type Anthropic from "@anthropic-ai/sdk";
import { config } from "./config.js";
import { assertReadOnlySql } from "./sqlGuard.js";
import { tzForRestaurant, nowInTz, isOpenNow, type HourRange } from "./tz.js";

const { Pool } = pg;

export const pool = new Pool({
  host: config.pg.host,
  port: config.pg.port,
  user: config.pg.user,
  password: config.pg.password,
  database: config.pg.database,
  ssl: config.pg.ssl ? { rejectUnauthorized: config.pg.sslRejectUnauthorized } : false,
  // 10 conexões: conversas paralelas + monitor + analyst + reminders competem
  // pelo pool; 5 virava gargalo sob carga real.
  max: Number(process.env.PGPOOL_MAX ?? 10),
  idleTimeoutMillis: 30_000,
});

pool.on("error", (err) => {
  console.error("[pg] idle client error", err);
});

export async function findReservationByCode(code: string) {
  // Be tolerant about code format: customers may send the suffix only
  // ("RGSRQNJ4"), the full code ("TWK-RGSRQNJ4"), with lowercase, with extra
  // spaces, or with similar prefixes. We try exact match first (case-
  // insensitive), then with/without "TWK-", then a final suffix LIKE match.
  const normalized = code.trim().toUpperCase();
  const withoutPrefix = normalized.replace(/^TWK-/, "");
  const withPrefix = `TWK-${withoutPrefix}`;

  const { rows } = await pool.query(
    `SELECT r.reservation_id, r.reservation_code, r.booking_date, r.reservation_time,
            r.people, r.booking_status, r.booking_details, r.customer_stage,
            r.restaurant_id,
            d.name AS restaurant_name, d.city, d.country,
            d.email_for_reservations, d.telephone_of_the_establishment
       FROM public.reservations r
       JOIN public.db_restaurants d ON r.restaurant_id = d.restaurant_id
      WHERE UPPER(r.reservation_code) = $1
         OR UPPER(r.reservation_code) = $2
         OR UPPER(r.reservation_code) = $3
         OR UPPER(r.reservation_code) LIKE $4
      ORDER BY r.booking_date DESC NULLS LAST
      LIMIT 5`,
    [normalized, withPrefix, withoutPrefix, `%${withoutPrefix}`],
  );
  return rows;
}

export async function findReservationsByEmail(email: string) {
  const { rows } = await pool.query(
    `SELECT r.reservation_id, r.reservation_code, r.booking_date, r.reservation_time,
            r.people, r.booking_status, r.customer_stage,
            d.name AS restaurant_name, d.city, d.country
       FROM public.reservations r
       JOIN public.db_restaurants d ON r.restaurant_id = d.restaurant_id
       JOIN nextauth."User" u ON r.customer_id = u.id
      WHERE u.email = $1
      ORDER BY r.booking_date DESC
      LIMIT 25`,
    [email],
  );
  return rows;
}

export async function findReservationsByPhone(phone: string) {
  const { rows } = await pool.query(
    `SELECT r.reservation_id, r.reservation_code, r.booking_date, r.reservation_time,
            r.people, r.booking_status, d.name AS restaurant_name, d.city
       FROM public.reservations r
       JOIN public.db_restaurants d ON r.restaurant_id = d.restaurant_id
       JOIN nextauth."User" u ON r.customer_id = u.id
      WHERE u.phone = $1
      ORDER BY r.booking_date DESC
      LIMIT 25`,
    [phone],
  );
  return rows;
}

export async function getRestaurantOpeningHours(params: { restaurantId?: string; slug?: string }) {
  if (!params.restaurantId && !params.slug) {
    throw new Error("get_restaurant_opening_hours: informe restaurant_id ou slug");
  }
  const { rows } = await pool.query(
    `SELECT oh.weekday, oh.open_time, oh.close_time, d.name
       FROM public.opening_hours oh
       JOIN public.db_restaurants d ON oh.restaurant_id = d.restaurant_id
      WHERE ($1::text IS NOT NULL AND d.restaurant_id = $1)
         OR ($2::text IS NOT NULL AND d.slug = $2)
      ORDER BY oh.weekday`,
    [params.restaurantId ?? null, params.slug ?? null],
  );
  return rows;
}

export async function getRestaurantInfo(restaurantId: string) {
  const { rows } = await pool.query(
    `SELECT name, city, country, about_text, telephone_of_the_establishment,
            email_for_reservations, price_range_id, site_url
       FROM public.db_restaurants
      WHERE restaurant_id = $1 AND published = true`,
    [restaurantId],
  );
  return rows;
}

// Escrita direta em `reservations` (createReservation / updateReservation /
// cancelReservation) foi REMOVIDA em 2026-09-21. Eram funções sem chamador —
// código morto com poder de escrita numa tabela que, pelo ADR-004, só a
// plataforma altera. A Aria aplica decisões pela API do site
// (platformReservation.ts → POST /api/reservations/manage), nunca por SQL.

export async function findUser(params: { email?: string; phone?: string }) {
  const { rows } = await pool.query(
    `SELECT id, name, email, phone, role
       FROM nextauth."User"
      WHERE ($1::text IS NOT NULL AND email = $1)
         OR ($2::text IS NOT NULL AND phone = $2)
      LIMIT 5`,
    [params.email ?? null, params.phone ?? null],
  );
  return rows;
}

export async function logAttendanceEvent(params: {
  restaurantId: string | null;
  reservationId: string | null;
  description: string;
}) {
  // `update_events.id` é varchar SEM default: sem gerar o id aqui, o INSERT falhava
  // 100% das vezes ("null value in column id") e o registro do atendimento — que o
  // system prompt manda fazer — era perdido em silêncio (auditoria de 2026-09-22:
  // 10 chamadas, 0 sucessos).
  await pool.query(
    `INSERT INTO public.update_events
       (id, created_date, establishment_id, name, representative_actions, reservation_id)
     VALUES ('aria-' || gen_random_uuid()::text, NOW(), $1, $2, $3, $4)`,
    [params.restaurantId, "Atendimento Aria WhatsApp", params.description, params.reservationId],
  );
  return { ok: true };
}

export type SearchReservationsInput = {
  customerName?: string;
  customerEmail?: string;
  customerPhone?: string;
  reservationCode?: string;
  restaurantName?: string;
  dateFrom?: string;
  dateTo?: string;
  status?: string;
  limit?: number;
};

export async function searchReservations(input: SearchReservationsInput) {
  const conditions: string[] = [];
  const values: unknown[] = [];
  let i = 1;

  if (input.reservationCode) {
    conditions.push(`r.reservation_code ILIKE $${i++}`);
    values.push(`%${input.reservationCode}%`);
  }
  if (input.customerEmail) {
    conditions.push(`u.email ILIKE $${i++}`);
    values.push(`%${input.customerEmail}%`);
  }
  if (input.customerPhone) {
    conditions.push(`u.phone ILIKE $${i++}`);
    values.push(`%${input.customerPhone}%`);
  }
  if (input.customerName) {
    conditions.push(`u.name ILIKE $${i++}`);
    values.push(`%${input.customerName}%`);
  }
  if (input.restaurantName) {
    conditions.push(`d.name ILIKE $${i++}`);
    values.push(`%${input.restaurantName}%`);
  }
  if (input.dateFrom) {
    conditions.push(`r.booking_date >= $${i++}`);
    values.push(input.dateFrom);
  }
  if (input.dateTo) {
    conditions.push(`r.booking_date <= $${i++}`);
    values.push(input.dateTo);
  }
  if (input.status) {
    conditions.push(`r.booking_status = $${i++}`);
    values.push(input.status);
  }

  if (conditions.length === 0) {
    throw new Error("search_reservations: at least one filter is required");
  }

  const limit = Math.min(Math.max(input.limit ?? 25, 1), 100);
  values.push(limit);

  const { rows } = await pool.query(
    `SELECT r.reservation_id, r.reservation_code, r.booking_date, r.reservation_time,
            r.people, r.booking_status, r.booking_details, r.customer_stage,
            d.restaurant_id, d.name AS restaurant_name, d.city, d.country,
            u.name AS customer_name, u.email AS customer_email, u.phone AS customer_phone
       FROM public.reservations r
       JOIN public.db_restaurants d ON r.restaurant_id = d.restaurant_id
       LEFT JOIN nextauth."User" u ON r.customer_id = u.id
      WHERE ${conditions.join(" AND ")}
      ORDER BY r.booking_date DESC, r.reservation_time DESC
      LIMIT $${i}`,
    values,
  );
  return rows;
}

export type SearchRestaurantsInput = {
  city?: string;
  country?: string;
  nameQuery?: string;
  cuisine?: string;
  limit?: number;
};

// Histórico de resposta (90 dias), exposto ao modelo em toda busca de restaurante. Em 11/09 a Aria
// ofereceu a um cliente irritado três casas "com disponibilidade imediata" que nunca tinham confirmado
// um único pedido pela plataforma. Critério idêntico ao do Guardião da Reserva: ≥4 pedidos em 90 dias
// e ≥50% aceitos. Aritmética inteira (aceitos*2 >= pedidos): nada de float.
const HISTORICO_90D = `SELECT restaurant_id, count(*)::int AS pedidos_90d,
         count(*) FILTER (WHERE booking_status ILIKE 'accept%')::int AS aceitos_90d
    FROM public.reservations
   WHERE created_date >= now() - interval '90 days'
   GROUP BY 1`;
const CAMPOS_HISTORICO = `coalesce(h.pedidos_90d, 0) AS pedidos_90d, coalesce(h.aceitos_90d, 0) AS aceitos_90d,
       (coalesce(h.pedidos_90d, 0) >= 4 AND coalesce(h.aceitos_90d, 0) * 2 >= coalesce(h.pedidos_90d, 0)) AS confirma_pedidos`;

export async function searchRestaurants(input: SearchRestaurantsInput) {
  const conditions: string[] = ["published = true"];
  const values: unknown[] = [];
  let i = 1;

  if (input.city) {
    conditions.push(`city ILIKE $${i++}`);
    values.push(`%${input.city}%`);
  }
  if (input.country) {
    conditions.push(`country ILIKE $${i++}`);
    values.push(`%${input.country}%`);
  }
  if (input.nameQuery) {
    conditions.push(`name ILIKE $${i++}`);
    values.push(`%${input.nameQuery}%`);
  }
  if (input.cuisine) {
    // Defensive: not all schemas have a cuisine column; fall back to about_text.
    conditions.push(`(about_text ILIKE $${i} OR name ILIKE $${i})`);
    values.push(`%${input.cuisine}%`);
    i++;
  }

  const limit = Math.min(Math.max(input.limit ?? 10, 1), 50);
  values.push(limit);

  const { rows } = await pool.query(
    `WITH h AS (${HISTORICO_90D})
     SELECT r.restaurant_id, name, city, country, slug, price_range_id, site_url, url_page_twk,
            ${CAMPOS_HISTORICO}
       FROM public.db_restaurants r
       LEFT JOIN h ON h.restaurant_id = r.restaurant_id
      WHERE ${conditions.join(" AND ")}
      ORDER BY confirma_pedidos DESC, name
      LIMIT $${i}`,
    values,
  );
  return rows;
}

export type DiscoverRestaurantsInput = {
  query: string;
  city?: string;
  country?: string;
  limit?: number;
};

// Se a extensão `unaccent` estiver disponível, a busca normaliza acentos
// ("São Paulo" casa com "sao paulo"). Detectado uma vez no startup
// (detectUnaccent), com fallback transparente para busca sem normalização.
let _unaccentAvailable = false;

export async function detectUnaccent(): Promise<void> {
  try {
    const { rows } = await pool.query(
      `SELECT 1 FROM pg_extension WHERE extname = 'unaccent'`,
    );
    _unaccentAvailable = rows.length > 0;
  } catch {
    _unaccentAvailable = false;
  }
  console.log(
    `[db] busca textual ${_unaccentAvailable ? "COM" : "sem"} normalização de acentos (unaccent ${_unaccentAvailable ? "disponível" : "indisponível"})`,
  );
}

/**
 * Descoberta por RELEVÂNCIA usando full-text search nativo do Postgres
 * (websearch_to_tsquery + ts_rank) sobre nome + about_text + cidade + país.
 * Entende consultas em linguagem natural / "vibe" ("lugar romântico com vista",
 * "izakaya animada", "bom para fechar negócio") — não só keyword exata.
 *
 * Não exige nenhuma extensão (config 'simple'); usa `unaccent` automaticamente
 * se disponível. Se o full-text não casar nada, cai para um ILIKE tolerante,
 * para nunca regredir em relação à busca antiga.
 */
export async function discoverRestaurants(input: DiscoverRestaurantsInput) {
  const limit = Math.min(Math.max(input.limit ?? 6, 1), 20);
  const q = input.query?.trim() ?? "";
  const u = (expr: string) => (_unaccentAvailable ? `unaccent(${expr})` : expr);

  const textExpr =
    `coalesce(name,'') || ' ' || coalesce(about_text,'') || ' ' || ` +
    `coalesce(city,'') || ' ' || coalesce(country,'')`;
  const ftsDoc = `to_tsvector('simple', ${u(textExpr)})`;
  const ftsQuery = `websearch_to_tsquery('simple', ${u("$1")})`;

  if (q) {
    const { rows } = await pool.query(
      `WITH h AS (${HISTORICO_90D})
       SELECT r.restaurant_id, name, city, country, slug, price_range_id, site_url, url_page_twk,
              ts_rank(${ftsDoc}, ${ftsQuery}) AS rank, ${CAMPOS_HISTORICO}
         FROM public.db_restaurants r
         LEFT JOIN h ON h.restaurant_id = r.restaurant_id
        WHERE published = true
          AND ($2::text IS NULL OR city ILIKE $2)
          AND ($3::text IS NULL OR country ILIKE $3)
          AND ${ftsDoc} @@ ${ftsQuery}
        ORDER BY rank DESC, name ASC
        LIMIT $4`,
      [q, input.city ? `%${input.city}%` : null, input.country ? `%${input.country}%` : null, limit],
    );
    if (rows.length > 0) return rows;
  }

  // Fallback ILIKE (também usado quando query vem vazia — só filtros).
  const { rows } = await pool.query(
    `WITH h AS (${HISTORICO_90D})
     SELECT r.restaurant_id, name, city, country, slug, price_range_id, site_url, url_page_twk,
            ${CAMPOS_HISTORICO}
       FROM public.db_restaurants r
       LEFT JOIN h ON h.restaurant_id = r.restaurant_id
      WHERE published = true
        AND ($2::text IS NULL OR city ILIKE $2)
        AND ($3::text IS NULL OR country ILIKE $3)
        AND ($1::text IS NULL OR ${u("name")} ILIKE ${u("$1")}
                              OR ${u("coalesce(about_text,'')")} ILIKE ${u("$1")})
      ORDER BY confirma_pedidos DESC, name ASC
      LIMIT $4`,
    [q ? `%${q}%` : null, input.city ? `%${input.city}%` : null, input.country ? `%${input.country}%` : null, limit],
  );
  return rows;
}

export type NearbyRestaurantsInput = {
  latitude: number;
  longitude: number;
  city?: string;
  cuisine?: string;
  maxDistanceKm?: number;
  onlyOpen?: boolean;
  limit?: number;
};

/**
 * Restaurantes ordenados por distância (Haversine) das coordenadas do cliente,
 * já anotados com os HORÁRIOS DE HOJE e um flag `open_now` ("aberto agora").
 *
 * open_now/today_hours são calculados NO FUSO DO PRÓPRIO RESTAURANTE
 * (inferido de país/cidade em tz.ts; fallback: config.localTz) — um bistrô em
 * Paris às 20h locais aparece aberto mesmo com o servidor em São Paulo.
 * opening_hours.weekday segue a convenção do Postgres (0=domingo … 6=sábado).
 * O array today_hours é sempre devolvido para o agente apresentar os horários
 * mesmo quando o open_now não puder ser determinado.
 */
export async function findRestaurantsNear(input: NearbyRestaurantsInput) {
  const limit = Math.min(Math.max(input.limit ?? 5, 1), 20);
  const maxKm = input.maxDistanceKm ?? null;

  let rows: Array<Record<string, unknown>>;
  try {
    rows = await queryNearbyWithHours(input, limit);
    annotateOpenNow(rows);
  } catch (err) {
    // Fallback robusto: se a junção de horários falhar (schema diferente etc.),
    // devolve só a proximidade — a Aria NUNCA fica sem resultado por isso.
    console.warn("[findRestaurantsNear] hours join falhou, usando fallback:", err instanceof Error ? err.message : err);
    rows = await queryNearbyBasic(input, limit);
  }

  let out = rows;
  if (maxKm !== null) out = out.filter((r) => Number(r.distance_km) <= maxKm);
  // onlyOpen só filtra quando temos o sinal open_now (no fallback ele vem undefined).
  if (input.onlyOpen && rows.some((r) => r.open_now !== undefined)) {
    out = out.filter((r) => r.open_now === true);
  }
  return out;
}

/**
 * Converte o week_hours agregado (todos os dias) em today_hours + open_now no
 * fuso do restaurante. Mutates rows in place; remove o week_hours do payload.
 */
function annotateOpenNow(rows: Array<Record<string, unknown>>): void {
  for (const r of rows) {
    const week = (r.week_hours ?? []) as Array<{ weekday: number; open: string; close: string }>;
    delete r.week_hours;
    const tz = tzForRestaurant(r.country as string | null, r.city as string | null) ?? config.localTz;
    const now = nowInTz(tz);
    const today: HourRange[] = week
      .filter((h) => Number(h.weekday) === now.weekday && h.open && h.close)
      .map((h) => ({ open: h.open, close: h.close }));
    r.today_hours = today.map((h) => `${h.open}–${h.close}`);
    r.open_now = today.length > 0 ? isOpenNow(today, now.minutes) : false;
  }
}

async function queryNearbyWithHours(input: NearbyRestaurantsInput, limit: number) {
  const { rows } = await pool.query(
    `WITH base AS (
       SELECT restaurant_id, name, city, country, slug, address_of_establishment AS address,
              latitude, longitude, price_range_id, site_url, about_text, url_page_twk,
              (2 * 6371 * asin(sqrt(
                power(sin(radians((latitude::float8 - $1::float8) / 2)), 2) +
                cos(radians($1::float8)) * cos(radians(latitude::float8)) *
                power(sin(radians((longitude::float8 - $2::float8) / 2)), 2)
              ))) AS distance_km
         FROM public.db_restaurants
        WHERE published = true AND latitude IS NOT NULL AND longitude IS NOT NULL
          AND ($3::text IS NULL OR LOWER(city) = LOWER($3))
          AND ($4::text IS NULL OR
               LOWER(COALESCE(about_text, '')) LIKE '%' || LOWER($4) || '%'
               OR LOWER(name) LIKE '%' || LOWER($4) || '%')
        ORDER BY distance_km ASC
        LIMIT $5
     )
     SELECT b.restaurant_id, b.name, b.city, b.country, b.slug, b.address,
            b.latitude, b.longitude, b.price_range_id, b.site_url, b.url_page_twk,
            b.distance_km,
            COALESCE(json_agg(json_build_object(
              'weekday', o.weekday::int,
              'open',    to_char(o.open_time::time,  'HH24:MI'),
              'close',   to_char(o.close_time::time, 'HH24:MI')
            ) ORDER BY o.weekday::int, o.open_time::time)
              FILTER (WHERE o.open_time IS NOT NULL AND o.close_time IS NOT NULL), '[]') AS week_hours
       FROM base b
       LEFT JOIN public.opening_hours o
         ON o.restaurant_id = b.restaurant_id
      GROUP BY b.restaurant_id, b.name, b.city, b.country, b.slug, b.address,
               b.latitude, b.longitude, b.price_range_id, b.site_url, b.url_page_twk, b.distance_km
      ORDER BY b.distance_km ASC`,
    [input.latitude, input.longitude, input.city ?? null, input.cuisine ?? null, limit],
  );
  return rows;
}

async function queryNearbyBasic(input: NearbyRestaurantsInput, limit: number) {
  const { rows } = await pool.query(
    `SELECT restaurant_id, name, city, country, slug, address_of_establishment AS address,
            latitude, longitude, price_range_id, site_url, url_page_twk,
            (2 * 6371 * asin(sqrt(
              power(sin(radians((latitude::float8 - $1::float8) / 2)), 2) +
              cos(radians($1::float8)) * cos(radians(latitude::float8)) *
              power(sin(radians((longitude::float8 - $2::float8) / 2)), 2)
            ))) AS distance_km
       FROM public.db_restaurants
      WHERE published = true AND latitude IS NOT NULL AND longitude IS NOT NULL
        AND ($3::text IS NULL OR LOWER(city) = LOWER($3))
        AND ($4::text IS NULL OR
             LOWER(COALESCE(about_text, '')) LIKE '%' || LOWER($4) || '%'
             OR LOWER(name) LIKE '%' || LOWER($4) || '%')
      ORDER BY distance_km ASC
      LIMIT $5`,
    [input.latitude, input.longitude, input.city ?? null, input.cuisine ?? null, limit],
  );
  return rows;
}

/**
 * Leitura livre do banco para o agente (tool run_sql_read). Blindada:
 *  - valida com assertReadOnlySql (só 1 SELECT/WITH, sem escrita, sem PII);
 *  - roda numa transação READ ONLY com statement_timeout curto;
 *  - limita o número de linhas retornadas.
 * Dá ao agente poder para localizar o que precisar (ex: url_page_twk de um
 * restaurante por nome) sem abrir mão de segurança.
 */
export async function runReadOnlyQuery(sql: string, maxRows = 50): Promise<unknown[]> {
  const safe = assertReadOnlySql(sql);
  const client = await pool.connect();
  try {
    await client.query("START TRANSACTION READ ONLY");
    await client.query("SET LOCAL statement_timeout = '5s'");
    const { rows } = await client.query(safe);
    return rows.slice(0, Math.max(1, Math.min(maxRows, 200)));
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
}

/**
 * Achar o LINK DE RESERVA (url_page_twk) de um restaurante pelo NOME aproximado.
 * À prova de descasamento de idioma na cidade (cliente diz "Milão", banco tem
 * "Milano"): se o filtro de cidade não casar, refaz a busca só por nome.
 * Resultados com url_page_twk preenchido vêm primeiro.
 */
export async function findBookingLinkByName(name: string, city?: string) {
  const run = async (useCity: boolean) => {
    const { rows } = await pool.query(
      `SELECT restaurant_id, name, city, country, slug, url_page_twk
         FROM public.db_restaurants
        WHERE published = true
          AND name ILIKE '%' || $1 || '%'
          AND ($2::text IS NULL OR city ILIKE '%' || $2 || '%')
        ORDER BY (url_page_twk IS NOT NULL AND url_page_twk <> '') DESC, name ASC
        LIMIT 8`,
      [name, useCity ? city ?? null : null],
    );
    return rows;
  };
  let rows = await run(Boolean(city));
  if (rows.length === 0 && city) rows = await run(false); // retry sem cidade (Milão vs Milano)
  return rows;
}

/**
 * Restaurantes por lista de IDs, preservando a ordem pedida. Usado pela tool
 * de lista interativa (send_restaurant_options) — o servidor resolve nome e
 * cidade direto do banco, nunca do que o modelo digitou.
 */
export async function getRestaurantsByIds(ids: string[]) {
  if (ids.length === 0) return [];
  const { rows } = await pool.query(
    `SELECT restaurant_id, name, city, country, url_page_twk
       FROM public.db_restaurants
      WHERE restaurant_id = ANY($1::text[]) AND published = true
      ORDER BY array_position($1::text[], restaurant_id)
      LIMIT 10`,
    [ids],
  );
  return rows;
}

export async function getRestaurantWithLocation(restaurantId: string) {
  try {
    const { rows } = await pool.query(
      `SELECT restaurant_id, name, city, country, slug, address_of_establishment AS address, latitude, longitude,
              telephone_of_the_establishment, email_for_reservations, site_url,
              about_text, url_page_twk
         FROM public.db_restaurants
        WHERE restaurant_id = $1 AND published = true`,
      [restaurantId],
    );
    return rows[0] ?? null;
  } catch (err) {
    // A coluna real é `address_of_establishment` (corrigido em 2026-09-22: o nome
    // `address` derrubava get_restaurant_location, compute_route e o link de reserva
    // em 100% das chamadas — o fallback abaixo salvava o fluxo, mas sem endereço).
    console.warn("[getRestaurantWithLocation] select completo falhou, usando essencial:", err instanceof Error ? err.message : err);
    const { rows } = await pool.query(
      `SELECT restaurant_id, name, city, country, slug, site_url, url_page_twk
         FROM public.db_restaurants
        WHERE restaurant_id = $1 AND published = true`,
      [restaurantId],
    );
    return rows[0] ?? null;
  }
}

// ─── Session checkpoints ─────────────────────────────────────────────────────
// Persiste o histórico de mensagens no banco para sobreviver a restarts.
// Imagens (base64) são substituídas por placeholder antes de gravar — evita
// inflar o banco com dados binários grandes.

function sanitizeMessagesForStorage(
  messages: Anthropic.MessageParam[],
): Anthropic.MessageParam[] {
  return messages.map((m) => ({
    ...m,
    content: Array.isArray(m.content)
      ? m.content.map((b) => {
          // Mídia em base64 (imagem ou PDF) é substituída por placeholder antes
          // de gravar — evita inflar o banco com binários grandes.
          const t = (b as { type?: string }).type;
          if (t === "image")
            return { type: "text", text: "[cliente enviou uma imagem]" } as Anthropic.TextBlockParam;
          if (t === "document")
            return { type: "text", text: "[cliente enviou um documento]" } as Anthropic.TextBlockParam;
          return b;
        })
      : m.content,
  }));
}

export async function saveSessionCheckpoint(
  chatId: string,
  messages: Anthropic.MessageParam[],
): Promise<void> {
  const safe = sanitizeMessagesForStorage(messages);
  await pool.query(
    `INSERT INTO public.aria_session_checkpoints (chat_id, messages, updated_at)
     VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT (chat_id) DO UPDATE
       SET messages = $2::jsonb, updated_at = NOW()`,
    [chatId, JSON.stringify(safe)],
  );
}

export async function loadSessionCheckpoint(
  chatId: string,
): Promise<Anthropic.MessageParam[] | null> {
  const { rows } = await pool.query(
    `SELECT messages FROM public.aria_session_checkpoints WHERE chat_id = $1`,
    [chatId],
  );
  if (!rows[0]) return null;
  return rows[0].messages as Anthropic.MessageParam[];
}

export async function deleteSessionCheckpoint(chatId: string): Promise<void> {
  await pool.query(
    `DELETE FROM public.aria_session_checkpoints WHERE chat_id = $1`,
    [chatId],
  );
}

// ─── Customer profiles ───────────────────────────────────────────────────────

export type CustomerProfile = {
  customer_phone: string;
  allergies: string[];
  dietary_restrictions: string[];
  cuisine_preferences: string[];
  cuisine_dislikes: string[];
  price_range: string | null;
  special_needs: string | null;
  notes: string | null;
  updated_at: Date;
};

export async function getCustomerProfile(phone: string): Promise<CustomerProfile | null> {
  const { rows } = await pool.query(
    `SELECT customer_phone, allergies, dietary_restrictions,
            cuisine_preferences, cuisine_dislikes,
            price_range, special_needs, notes, updated_at
       FROM public.aria_customer_profiles
      WHERE customer_phone = $1`,
    [phone],
  );
  return rows[0] ?? null;
}

export type UpsertProfileInput = {
  customerPhone: string;
  allergies?: string[];
  dietaryRestrictions?: string[];
  cuisinePreferences?: string[];
  cuisineDislikes?: string[];
  priceRange?: string;
  specialNeeds?: string;
  notes?: string;
};

export async function upsertCustomerProfile(input: UpsertProfileInput): Promise<CustomerProfile> {
  // Build SET clause dynamically — only touch supplied fields, always merge arrays.
  const { rows } = await pool.query(
    `INSERT INTO public.aria_customer_profiles
       (customer_phone, allergies, dietary_restrictions,
        cuisine_preferences, cuisine_dislikes,
        price_range, special_needs, notes, updated_at)
     VALUES ($1,
       COALESCE($2::text[], '{}'),
       COALESCE($3::text[], '{}'),
       COALESCE($4::text[], '{}'),
       COALESCE($5::text[], '{}'),
       $6, $7, $8, NOW())
     ON CONFLICT (customer_phone) DO UPDATE SET
       allergies            = array(SELECT DISTINCT unnest(
                                aria_customer_profiles.allergies ||
                                COALESCE($2::text[], '{}'))),
       dietary_restrictions = array(SELECT DISTINCT unnest(
                                aria_customer_profiles.dietary_restrictions ||
                                COALESCE($3::text[], '{}'))),
       cuisine_preferences  = array(SELECT DISTINCT unnest(
                                aria_customer_profiles.cuisine_preferences ||
                                COALESCE($4::text[], '{}'))),
       cuisine_dislikes     = array(SELECT DISTINCT unnest(
                                aria_customer_profiles.cuisine_dislikes ||
                                COALESCE($5::text[], '{}'))),
       price_range   = COALESCE($6, aria_customer_profiles.price_range),
       special_needs = COALESCE($7, aria_customer_profiles.special_needs),
       -- Notes são acumulativas mas COM TETO: mantemos só os últimos ~6000
       -- caracteres (resumos mais recentes). Sem isso, o campo cresceria sem
       -- limite e inflaria custo/contexto a cada conversa.
       notes         = RIGHT(CASE
                         WHEN $8 IS NULL THEN aria_customer_profiles.notes
                         WHEN aria_customer_profiles.notes IS NULL THEN $8
                         ELSE aria_customer_profiles.notes || E'\n' || $8
                       END, 6000),
       updated_at = NOW()
     RETURNING customer_phone, allergies, dietary_restrictions,
               cuisine_preferences, cuisine_dislikes,
               price_range, special_needs, notes, updated_at`,
    [
      input.customerPhone,
      input.allergies ?? null,
      input.dietaryRestrictions ?? null,
      input.cuisinePreferences ?? null,
      input.cuisineDislikes ?? null,
      input.priceRange ?? null,
      input.specialNeeds ?? null,
      input.notes ?? null,
    ],
  );
  return rows[0];
}

// ─── Deduplicação persistida de mensagens ────────────────────────────────────
// O WhatsApp reentrega webhooks (às vezes minutos depois, após um deploy). A
// dedup em memória se perde no restart; esta camada no banco sobrevive a
// restart e a múltiplas réplicas, evitando resposta duplicada.

/**
 * Marca o wa_message_id como processado. Retorna `true` se é NOVO (deve
 * processar), `false` se já tinha sido visto (duplicado → descartar).
 */
export async function markMessageProcessed(waMessageId: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    `INSERT INTO public.aria_processed_messages (wa_message_id)
     VALUES ($1)
     ON CONFLICT (wa_message_id) DO NOTHING`,
    [waMessageId],
  );
  return (rowCount ?? 0) > 0;
}

/** Remove registros antigos de dedup (evita crescimento infinito da tabela). */
export async function pruneProcessedMessages(olderThanHours = 48): Promise<void> {
  await pool.query(
    `DELETE FROM public.aria_processed_messages
      WHERE processed_at < NOW() - ($1 || ' hours')::interval`,
    [String(olderThanHours)],
  );
}

// ─── Avaliações de experiência (pós-visita) ──────────────────────────────────

export type SaveReviewInput = {
  customerPhone: string;
  reservationCode?: string | null;
  restaurantId?: string | null;
  platformRating?: number | null;
  establishmentRating?: number | null;
  establishmentTags?: string[];
  platformTags?: string[];
  feedback?: string | null;
  language?: string | null;
};

/**
 * Persiste a avaliação da experiência do cliente. Upsert por reservation_code
 * (quando houver) — o cliente pode revisar antes de finalizar. Fica com
 * posted_to_platform=false até ser publicada na página do estabelecimento.
 */
export async function saveExperienceReview(input: SaveReviewInput) {
  const { rows } = await pool.query(
    `INSERT INTO public.aria_experience_reviews
       (customer_phone, reservation_code, restaurant_id,
        platform_rating, establishment_rating,
        establishment_tags, platform_tags, feedback, language, updated_at)
     VALUES ($1,$2,$3,$4,$5,
        COALESCE($6::text[],'{}'), COALESCE($7::text[],'{}'), $8, $9, NOW())
     ON CONFLICT (reservation_code) DO UPDATE SET
        restaurant_id        = COALESCE(EXCLUDED.restaurant_id, aria_experience_reviews.restaurant_id),
        platform_rating      = COALESCE(EXCLUDED.platform_rating, aria_experience_reviews.platform_rating),
        establishment_rating = COALESCE(EXCLUDED.establishment_rating, aria_experience_reviews.establishment_rating),
        establishment_tags   = CASE WHEN array_length(EXCLUDED.establishment_tags,1) IS NULL
                                    THEN aria_experience_reviews.establishment_tags ELSE EXCLUDED.establishment_tags END,
        platform_tags        = CASE WHEN array_length(EXCLUDED.platform_tags,1) IS NULL
                                    THEN aria_experience_reviews.platform_tags ELSE EXCLUDED.platform_tags END,
        feedback             = COALESCE(EXCLUDED.feedback, aria_experience_reviews.feedback),
        language             = COALESCE(EXCLUDED.language, aria_experience_reviews.language),
        updated_at           = NOW()
     RETURNING id, reservation_code, platform_rating, establishment_rating,
               establishment_tags, platform_tags, feedback, posted_to_platform`,
    [
      input.customerPhone,
      input.reservationCode ?? null,
      input.restaurantId ?? null,
      input.platformRating ?? null,
      input.establishmentRating ?? null,
      input.establishmentTags ?? null,
      input.platformTags ?? null,
      input.feedback ?? null,
      input.language ?? null,
    ],
  );
  return rows[0];
}

// ─── Escalações para humano ───────────────────────────────────────────────────

/**
 * v28 (ADR-022, 2/12/2026): TODA escalação passa por `decidirEscalacao`. Humano (JURIDICO) e caso de agente
 * (REMOCAO/CORRECAO_LISTAGEM, fila do MAESTRO) nascem abertos com dono; o resto nasce já encerrado
 * (telemetria com nota) — fica para auditoria, e o agente resolve pelas ferramentas.
 */
function colunasAdr022(d: ReturnType<typeof decidirEscalacao>): { status: string; resolvedBy: string | null; nota: string | null; dono: string | null } {
  return d.classe === "telemetria"
    ? { status: "resolved", resolvedBy: "adr-022-telemetria", nota: d.nota, dono: null }
    : { status: "open", resolvedBy: null, nota: null, dono: d.dono };
}

export async function logEscalation(p: {
  tag: string;
  summary: string;
  phone: string;
  reservationCode?: string | null;
  /** v28: a mensagem original, para o sinal jurídico ser lido na fonte. */
  texto?: string | null;
}): Promise<ReturnType<typeof decidirEscalacao>> {
  const d = decidirEscalacao({ tag: p.tag, summary: p.summary, texto: p.texto });
  const c = colunasAdr022(d);
  await pool.query(
    `INSERT INTO public.aria_escalations (tag, summary, phone, reservation_code, assigned_to, status, resolved_at, resolved_by, resolution_note)
     VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $6 = 'resolved' THEN NOW() END, $7, $8)`,
    [d.tag, p.summary, p.phone, p.reservationCode ?? null, c.dono, c.status, c.resolvedBy, c.nota],
  );
  return d;
}

/**
 * v20: uma escalação por INCIDENTE. De 02 a 05/10/2026 o modelo ficou sem crédito por 70 horas e
 * o painel recebeu 76 escalações URGENTE do mesmo fato (dedup de 1 h em memória). Aqui o dedup é
 * o próprio painel: enquanto houver escalação ABERTA cujo resumo começa com um dos `prefixos`,
 * não se abre outra. Devolve true se abriu.
 */
export async function logEscalationUnica(p: {
  tag: string;
  summary: string;
  prefixos: string[];
  reservationCode?: string | null;
}): Promise<boolean> {
  const d = decidirEscalacao({ tag: p.tag, summary: p.summary });
  const c = colunasAdr022(d);
  const { rows } = await pool.query(
    `INSERT INTO public.aria_escalations (tag, summary, phone, reservation_code, assigned_to, status, resolved_at, resolved_by, resolution_note)
     SELECT $1, $2, '', $3, $5, $6, CASE WHEN $6 = 'resolved' THEN NOW() END, $7, $8
      WHERE NOT EXISTS (
        SELECT 1 FROM public.aria_escalations e
         WHERE e.status = 'open' AND left(e.summary, 200) LIKE ANY($4::text[]))
     RETURNING id`,
    [d.tag, p.summary, p.reservationCode ?? null, p.prefixos.map((x) => x.replace(/[\\%_]/g, "\\$&") + "%"), c.dono, c.status, c.resolvedBy, c.nota],
  );
  return rows.length > 0;
}

/** v20: o incidente acabou — fecha as escalações abertas dele. Devolve quantas fechou e a mais antiga. */
/**
 * v22 (2026-10-22, plano B4): escalação ACIONÁVEL — nasce com dono e com a ação no resumo, uma por
 * conversa enquanto aberta (dedup pelo prefixo `[responder] <chat>`). Devolve true se abriu.
 */
export async function logEscalationAcionavel(p: {
  tag: string;
  summary: string;
  phone: string;
  prefixo: string;
  dono: string;
  reservationCode?: string | null;
}): Promise<boolean> {
  const d = decidirEscalacao({ tag: p.tag, summary: p.summary });
  const c = colunasAdr022(d);
  const { rows } = await pool.query(
    `INSERT INTO public.aria_escalations (tag, summary, phone, reservation_code, assigned_to, status, resolved_at, resolved_by, resolution_note)
     SELECT $1, $2, $3, $4, $5, $7, CASE WHEN $7 = 'resolved' THEN NOW() END, $8, $9
      WHERE NOT EXISTS (
        SELECT 1 FROM public.aria_escalations e
         WHERE e.status = 'open' AND left(e.summary, 200) LIKE $6)
     RETURNING id`,
    [d.tag, p.summary, p.phone, p.reservationCode ?? null, c.dono ?? p.dono, p.prefixo.replace(/[\\%_]/g, "\\$&") + "%", c.status, c.resolvedBy, c.nota],
  );
  return rows.length > 0;
}

/**
 * v28 (ADR-022 §7): encerra em lote, com nota, tudo o que estava aberto antes de `ate` — menos os casos de
 * agente (REMOCAO/CORRECAO_LISTAGEM), que a retenção do MAESTRO lê e fecha sozinha. Idempotente; nunca apaga.
 */
export async function encerrarFilaAnterior(ate: Date, por = "adr-022"): Promise<number> {
  const { rows } = await pool.query(
    `UPDATE public.aria_escalations
        SET status = 'resolved', resolved_at = NOW(), resolved_by = $2, resolution_note = $3
      WHERE status = 'open' AND created_at < $1
        AND tag NOT IN ('REMOCAO_LISTAGEM', 'CORRECAO_LISTAGEM')
      RETURNING id`,
    [ate.toISOString(), por, NOTA_ENCERRAMENTO_ADR022],
  );
  return rows.length;
}

// ─── v28 (ADR-022 §2/§3): preferências da casa, sem DDL ──────────────────────
// A casa que não abre links ou que exige o telefone fica marcada em aria_contact_consent (dono: Suporte),
// na linha `email:<endereço>` de tipo estabelecimento, no campo livre `motivo` ("adr022:sem_link,exige_telefone").

export type PrefCasa = "sem_link" | "exige_telefone";

export async function prefsCasa(emailCasa: string): Promise<PrefCasa[]> {
  const chave = `email:${String(emailCasa ?? "").trim().toLowerCase()}`;
  const { rows } = await pool.query<{ motivo: string | null }>(
    `SELECT motivo FROM public.aria_contact_consent WHERE phone = $1 AND tipo = 'estabelecimento' LIMIT 1`,
    [chave],
  );
  const m = rows[0]?.motivo ?? "";
  const mm = /adr022:([a-z_,]+)/.exec(m);
  return mm ? (mm[1].split(",").filter((x): x is PrefCasa => x === "sem_link" || x === "exige_telefone")) : [];
}

export async function marcarPrefCasa(emailCasa: string, pref: PrefCasa, restaurantId?: string | null): Promise<PrefCasa[]> {
  const chave = `email:${String(emailCasa ?? "").trim().toLowerCase()}`;
  const atuais = await prefsCasa(emailCasa);
  const novas = Array.from(new Set([...atuais, pref]));
  const motivo = `adr022:${novas.join(",")}`;
  await pool.query(
    `INSERT INTO public.aria_contact_consent (phone, outbound_opted_out, source, updated_at, tipo, restaurant_id, motivo)
     VALUES ($1, false, 'aria-adr022', NOW(), 'estabelecimento', $2, $3)
     ON CONFLICT (phone) DO UPDATE SET motivo = $3, updated_at = NOW(), restaurant_id = COALESCE(public.aria_contact_consent.restaurant_id, $2)`,
    [chave, restaurantId ?? null, motivo],
  );
  return novas;
}

/** v28: o cliente de uma reserva (nome, e-mail, telefone), pelo código — para a ficha à casa e a carta de desfecho. */
export async function clienteDaReserva(code: string): Promise<{ reservation_code: string; booking_date: string; reservation_time: string | null; people: number | null; booking_details: string | null; restaurant_name: string | null; restaurant_id: string | null; customer_name: string | null; customer_email: string | null; customer_phone: string | null } | null> {
  const normalized = String(code ?? "").trim().toUpperCase().replace(/^TWK-/, "");
  const { rows } = await pool.query(
    `SELECT r.reservation_code, to_char(r.booking_date, 'YYYY-MM-DD') AS booking_date, r.reservation_time::text AS reservation_time,
            r.people, r.booking_details, r.restaurant_id, d.name AS restaurant_name,
            u.name AS customer_name, u.email AS customer_email, u.phone AS customer_phone
       FROM public.reservations r
       JOIN public.db_restaurants d ON r.restaurant_id = d.restaurant_id
       LEFT JOIN nextauth."User" u ON r.customer_id = u.id
      WHERE UPPER(r.reservation_code) IN ($1, $2)
      ORDER BY r.booking_date DESC NULLS LAST
      LIMIT 1`,
    [normalized, `TWK-${normalized}`],
  );
  return rows[0] ?? null;
}

/** v28 (ADR-022 §6): a reserva viva de um aviso de sistema (casa + data + cliente), para avisar o cliente certo. */
export async function reservaPorCasaDataCliente(p: { casa: string | null; cliente: string | null; dataMesa: string | null }): Promise<{ reservation_code: string; booking_date: string; reservation_time: string | null; restaurant_name: string | null; customer_name: string | null; customer_email: string | null; customer_phone: string | null } | null> {
  if (!p.casa || !p.cliente) return null;
  const m = /(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})/.exec(p.dataMesa ?? "");
  const data = m ? `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}` : null;
  const { rows } = await pool.query(
    `SELECT r.reservation_code, to_char(r.booking_date, 'YYYY-MM-DD') AS booking_date, r.reservation_time::text AS reservation_time,
            d.name AS restaurant_name, u.name AS customer_name, u.email AS customer_email, u.phone AS customer_phone
       FROM public.reservations r
       JOIN public.db_restaurants d ON r.restaurant_id = d.restaurant_id
       LEFT JOIN nextauth."User" u ON r.customer_id = u.id
      WHERE r.expired_at IS NULL
        AND d.name ILIKE '%' || $1 || '%'
        AND u.name ILIKE '%' || $2 || '%'
        AND ($3::date IS NULL OR r.booking_date = $3::date)
      ORDER BY r.booking_date ASC
      LIMIT 1`,
    [p.casa, p.cliente.split(/\s+/)[0], data],
  );
  return rows[0] ?? null;
}

/**
 * v22 (plano B4): a fila volta a ser fila. Fecha, com nota (nunca apaga), o que não pede ação humana:
 * avisos do juiz (as notas estão em aria_quality_scores) e do revisor indisponível (o monitor já vigia o
 * modelo), e as retenções/compromissos com mais de `dias` dias — o cliente já escreveu de novo ou a mesa
 * já passou. Roda uma vez na subida; devolve quantas fechou.
 */
export async function fecharEscalacoesTelemetria(prefixosTelemetria: string[], prefixosVencem: string[], dias: number): Promise<number> {
  const like = (xs: string[]) => xs.map((x) => x.replace(/[\\%_]/g, "\\$&") + "%");
  const { rows } = await pool.query(
    `UPDATE public.aria_escalations
        SET status = 'resolved', resolved_at = NOW(), resolved_by = 'aria-v22',
            resolution_note = CASE WHEN left(summary, 200) LIKE ANY($1::text[])
                                   THEN 'telemetria, não escalação (B4): motivos em aria_quality_scores / aria_scope_blocks'
                                   ELSE 'vencida (B4): mais de ' || $3 || ' dias sem ação — a conversa seguiu ou a mesa passou' END
      WHERE status = 'open' AND tag = 'ALTA'
        AND (left(summary, 200) LIKE ANY($1::text[])
             OR (left(summary, 200) LIKE ANY($2::text[]) AND created_at < NOW() - ($3 || ' days')::interval))
      RETURNING id`,
    [like(prefixosTelemetria), like(prefixosVencem), String(dias)],
  );
  return rows.length;
}

/**
 * v22 (plano B3): o e-mail do cliente de uma conversa de WhatsApp, para a carta sair pelo canal do pedido
 * quando a janela de 24 h fechou. Ordem: número ligado por opt-in (customer_id) → reserva citada → telefone
 * da conta igual ao número. Nunca adivinha: sem correspondência, null.
 */
export async function emailDoCliente(p: { chatId: string; reservationCode?: string | null }): Promise<string | null> {
  const digitos = p.chatId.replace(/\D/g, "");
  const { rows } = await pool.query<{ email: string | null }>(
    `SELECT u.email
       FROM nextauth."User" u
      WHERE u.id = (SELECT cc.customer_id FROM public.aria_contact_consent cc
                     WHERE cc.tipo = 'cliente' AND regexp_replace(cc.phone, '\\D', '', 'g') = $1 AND cc.customer_id IS NOT NULL
                     ORDER BY cc.updated_at DESC LIMIT 1)
         OR ($2::text IS NOT NULL AND u.id = (SELECT r.customer_id FROM public.reservations r WHERE r.reservation_code = $2 LIMIT 1))
         OR ($1 <> '' AND regexp_replace(COALESCE(u.phone, ''), '\\D', '', 'g') = $1)
      ORDER BY (u.id = (SELECT r.customer_id FROM public.reservations r WHERE r.reservation_code = $2 LIMIT 1)) DESC NULLS LAST
      LIMIT 1`,
    [digitos, p.reservationCode ?? null],
  );
  const email = rows[0]?.email?.trim().toLowerCase() ?? null;
  return email && email.includes("@") ? email : null;
}

export async function resolverEscalacoes(prefixos: string[], nota: string): Promise<{ fechadas: number; desde: Date | null }> {
  const { rows } = await pool.query<{ created_at: Date }>(
    `UPDATE public.aria_escalations
        SET status = 'resolved', resolved_at = NOW(), resolved_by = 'monitor', resolution_note = $2
      WHERE status = 'open' AND left(summary, 200) LIKE ANY($1::text[])
      RETURNING created_at`,
    [prefixos.map((x) => x.replace(/[\\%_]/g, "\\$&") + "%"), nota],
  );
  const desde = rows.length ? new Date(Math.min(...rows.map((r) => new Date(r.created_at).getTime()))) : null;
  return { fechadas: rows.length, desde };
}

// ─── Consentimento de outbound (opt-out de lembretes/avaliações) ──────────────

export async function setOutboundConsent(
  phone: string,
  optedOut: boolean,
  source: string,
): Promise<void> {
  await pool.query(
    `INSERT INTO public.aria_contact_consent (phone, outbound_opted_out, source, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (phone) DO UPDATE
       SET outbound_opted_out = $2, source = $3, updated_at = NOW()`,
    [phone, optedOut, source],
  );
}

/** Linha de consentimento do número (E.164), ou null se nunca foi marcado. */
export async function getConsentRow(phone: string): Promise<LinhaConsentimento | null> {
  const { rows } = await pool.query<LinhaConsentimento>(
    `SELECT whatsapp_reservas, outbound_opted_out, whatsapp_indisponivel, tipo, idioma FROM public.aria_contact_consent WHERE phone = $1`,
    [phone],
  );
  return rows[0] ?? null;
}

/** Regra única de envio de WhatsApp de reservas (opt-in). Erro de banco = não envia. */
export async function podeReceberWhatsAppReservas(phone: string): Promise<DecisaoConsentimento> {
  try {
    return decidirEnvioWhatsApp(await getConsentRow(phone));
  } catch (err) {
    console.warn("[consent] leitura falhou — tratando como sem opt-in:", err instanceof Error ? err.message : err);
    return { ok: false, motivo: "sem_opt_in" };
  }
}

// ─── v26 (ADR-020): um telefone em várias casas ──────────────────────────────
//
// A tabela de ligação `aria_venue_phones` nasce pela porta única do DBA, com a frase do fundador
// (CREATE TABLE em public), e NÃO pelas migrations de boot da Aria. Até lá, a Aria se comporta
// como na v25: esta verificação descobre a tabela (`to_regclass`) e escolhe a consulta certa.
// Resultado positivo fica em cache para sempre (tabela não some sozinha); negativo é reconferido
// a cada 5 min, para a DDL entrar em vigor sem redeploy. Erro de leitura = "não existe" (fail-closed
// para o modelo novo, mas sem derrubar o modelo antigo).
let ligacaoCasas: { existe: boolean; conferidoEm: number } | null = null;
const RECONFERIR_LIGACAO_MS = 5 * 60_000;

export async function temTabelaLigacaoCasas(): Promise<boolean> {
  const agora = Date.now();
  if (ligacaoCasas && (ligacaoCasas.existe || agora - ligacaoCasas.conferidoEm < RECONFERIR_LIGACAO_MS)) return ligacaoCasas.existe;
  try {
    const { rows } = await pool.query<{ existe: boolean }>(`SELECT to_regclass($1) IS NOT NULL AS existe`, [TABELA_LIGACAO]);
    const existe = !!rows[0]?.existe;
    if (existe && !ligacaoCasas?.existe) console.log(`[consent] tabela de ligação casa⇄telefone encontrada (${TABELA_LIGACAO}) — modelo ADR-020 ativo`);
    ligacaoCasas = { existe, conferidoEm: agora };
    return existe;
  } catch (err) {
    console.warn("[consent] não consegui conferir a tabela de ligação — seguindo pelo modelo antigo:", err instanceof Error ? err.message : err);
    ligacaoCasas = { existe: false, conferidoEm: agora };
    return false;
  }
}

/** Só para testes e para a rotina de saúde: esquece o cache da verificação acima. */
export function esquecerCacheLigacaoCasas(): void {
  ligacaoCasas = null;
}

/**
 * Linhas de consentimento de uma casa — todas, inclusive as bloqueadas (quem decide é
 * `filtrarDestinatariosCasa`; quem explica o "sem destinatário" é `explicarSemDestinatario`).
 */
export async function getVenueConsentRows(restaurantId: string): Promise<LinhaDestinatarioCasa[]> {
  const { rows } = await pool.query<LinhaDestinatarioCasa>(sqlDestinatariosCasa(await temTabelaLigacaoCasas()), [restaurantId]);
  return rows;
}

/** Casas que um número de estabelecimento atende (linha legada + ligações), sem repetição por aqui. */
export async function getCasasDoNumero(phoneE164: string): Promise<CasaDoNumero[]> {
  const { rows } = await pool.query<CasaDoNumero>(sqlCasasDoNumero(await temTabelaLigacaoCasas()), [phoneE164]);
  return rows;
}

/**
 * Marca (ou desmarca) um número para receber WhatsApp de reservas. Nunca mexe no opt-out do cliente.
 *
 * v26: para ESTABELECIMENTO com `restaurantId`, quando a tabela de ligação existe, a marcação da
 * casa vai para `aria_venue_phones` (par casa⇄telefone) e a linha do telefone em
 * `aria_contact_consent` guarda só a identidade e as travas: o `restaurant_id` legado NÃO é
 * sobrescrito quando já aponta para outra casa (até a v25 a segunda casa roubava o número da
 * primeira em silêncio), e `whatsapp_reservas` legado só acompanha quando a linha é da mesma casa
 * ou ainda não tem casa. Sem a tabela, comportamento da v25.
 */
export async function setWhatsAppReservas(p: {
  phone: string;
  ligado: boolean;
  tipo: "cliente" | "estabelecimento";
  restaurantId?: string | null;
  source: string;
  motivo?: string | null;
  idioma?: string | null;
}): Promise<{ ligacao: boolean }> {
  const porLigacao = p.tipo === "estabelecimento" && !!p.restaurantId && (await temTabelaLigacaoCasas());
  if (!porLigacao) {
    await pool.query(
      `INSERT INTO public.aria_contact_consent (phone, whatsapp_reservas, tipo, restaurant_id, source, motivo, idioma, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
       ON CONFLICT (phone) DO UPDATE
         SET whatsapp_reservas = EXCLUDED.whatsapp_reservas, tipo = EXCLUDED.tipo,
             restaurant_id = COALESCE(EXCLUDED.restaurant_id, aria_contact_consent.restaurant_id),
             source = EXCLUDED.source, motivo = EXCLUDED.motivo,
             idioma = COALESCE(EXCLUDED.idioma, aria_contact_consent.idioma), updated_at = NOW()`,
      [p.phone, p.ligado, p.tipo, p.restaurantId ?? null, p.source, p.motivo ?? null, p.idioma ?? null],
    );
    return { ligacao: false };
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // 1. identidade do telefone: existe, é de estabelecimento; a casa legada só entra se a linha não tinha nenhuma.
    await client.query(
      `INSERT INTO public.aria_contact_consent (phone, whatsapp_reservas, tipo, restaurant_id, source, motivo, idioma, updated_at)
       VALUES ($1, $2, 'estabelecimento', $3, $4, $5, $6, NOW())
       ON CONFLICT (phone) DO UPDATE
         SET tipo = 'estabelecimento',
             restaurant_id = COALESCE(aria_contact_consent.restaurant_id, EXCLUDED.restaurant_id),
             whatsapp_reservas = CASE WHEN aria_contact_consent.restaurant_id IS NULL OR aria_contact_consent.restaurant_id = EXCLUDED.restaurant_id
                                      THEN EXCLUDED.whatsapp_reservas ELSE aria_contact_consent.whatsapp_reservas END,
             source = EXCLUDED.source, motivo = EXCLUDED.motivo,
             idioma = COALESCE(EXCLUDED.idioma, aria_contact_consent.idioma), updated_at = NOW()`,
      [p.phone, p.ligado, p.restaurantId, p.source, p.motivo ?? null, p.idioma ?? null],
    );
    // 2. a ligação casa⇄telefone, que vence a linha legada para este par (inclusive para desligar).
    await client.query(
      `INSERT INTO ${TABELA_LIGACAO} (restaurant_id, phone, whatsapp_reservas, idioma, source, motivo, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW())
       ON CONFLICT (restaurant_id, phone) DO UPDATE
         SET whatsapp_reservas = EXCLUDED.whatsapp_reservas, idioma = COALESCE(EXCLUDED.idioma, ${TABELA_LIGACAO}.idioma),
             source = EXCLUDED.source, motivo = EXCLUDED.motivo, updated_at = NOW()`,
      [p.restaurantId, p.phone, p.ligado, p.idioma ?? null, p.source, p.motivo ?? null],
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return { ligacao: true };
}

export async function isOptedOut(phone: string): Promise<boolean> {
  const { rows } = await pool.query(
    `SELECT 1 FROM public.aria_contact_consent WHERE phone = $1 AND outbound_opted_out = true`,
    [phone],
  );
  return rows.length > 0;
}

/**
 * v19: lista de bloqueio por indisponibilidade. Só marca número que JÁ tem linha de consentimento
 * (quem não tem linha já não recebe). Devolve quantas linhas mudaram: 0 = nada a bloquear.
 */
export async function marcarWhatsAppIndisponivel(phone: string, motivo: string): Promise<number> {
  const r = await pool.query(
    `UPDATE public.aria_contact_consent
        SET whatsapp_indisponivel = true, indisponivel_motivo = $2, indisponivel_em = NOW(), updated_at = NOW()
      WHERE phone = $1 AND whatsapp_indisponivel = false`,
    [phone, motivo],
  );
  return r.rowCount ?? 0;
}

/** v19: o número nos escreveu — tem WhatsApp. Sai da lista de bloqueio por indisponibilidade (o PARAR fica). */
export async function limparWhatsAppIndisponivel(phone: string): Promise<number> {
  const r = await pool.query(
    `UPDATE public.aria_contact_consent
        SET whatsapp_indisponivel = false, indisponivel_motivo = NULL, indisponivel_em = NULL, updated_at = NOW()
      WHERE phone = $1 AND whatsapp_indisponivel = true`,
    [phone],
  );
  return r.rowCount ?? 0;
}

// ─── v20: opt-in pedido pelo próprio cliente ──────────────────────────────────

export type ReservaOptIn = {
  reservation_code: string;
  customer_id: string | null;
  restaurant_name: string | null;
  account_phone: string | null;
  /** Mesa de hoje em diante (ou de ontem): reserva antiga não vincula número novo. */
  viva: boolean;
};

export async function getReservaParaOptIn(reservationCode: string): Promise<ReservaOptIn | null> {
  const { rows } = await pool.query<ReservaOptIn>(
    `SELECT r.reservation_code, r.customer_id, d.name AS restaurant_name, u.phone AS account_phone,
            (r.booking_date >= CURRENT_DATE - 1) AS viva
       FROM public.reservations r
       LEFT JOIN public.db_restaurants d ON d.restaurant_id = r.restaurant_id
       LEFT JOIN nextauth."User" u       ON u.id = r.customer_id
      WHERE r.reservation_code = $1
      LIMIT 1`,
    [reservationCode],
  );
  return rows[0] ?? null;
}

/**
 * Grava o opt-in do cliente no número que ESCREVEU e liga esse número ao cliente.
 * O pedido explícito dele reabre o que um "PARAR" antigo tinha fechado e tira o número da lista
 * de indisponíveis (ele acabou de escrever: tem WhatsApp). Número de estabelecimento nunca vira
 * cliente por este caminho. Devolve false se nada foi gravado.
 */
export async function registrarOptInCliente(p: {
  phone: string;
  customerId: string;
  idioma: string | null;
  motivo: string;
}): Promise<boolean> {
  const r = await pool.query(
    `INSERT INTO public.aria_contact_consent (phone, whatsapp_reservas, tipo, customer_id, source, motivo, idioma, updated_at)
     VALUES ($1, true, 'cliente', $2, 'cliente_whatsapp', $3, $4, NOW())
     ON CONFLICT (phone) DO UPDATE
       SET whatsapp_reservas = true, customer_id = EXCLUDED.customer_id, source = EXCLUDED.source,
           motivo = EXCLUDED.motivo, idioma = COALESCE(EXCLUDED.idioma, aria_contact_consent.idioma),
           outbound_opted_out = false, whatsapp_indisponivel = false, indisponivel_motivo = NULL,
           indisponivel_em = NULL, updated_at = NOW()
     WHERE aria_contact_consent.tipo <> 'estabelecimento'`,
    [p.phone, p.customerId, p.motivo, p.idioma],
  );
  return (r.rowCount ?? 0) > 0;
}

/**
 * Quem não podia receber teve os lembretes marcados como tratados (para a varredura não regravar
 * "sem opt-in" a cada tique). Quando o opt-in chega, essas marcas voltam a abrir — só as de mesa
 * de ontem em diante, só as de cliente, e nunca a de uma mensagem que realmente saiu.
 */
export async function reabrirLembretesDoCliente(p: { customerId?: string | null; phone?: string | null }): Promise<number> {
  if (!p.customerId && !p.phone) return 0;
  const r = await pool.query(
    `DELETE FROM public.aria_reminders_sent s
      USING public.reservations r
      WHERE r.reservation_code = s.reservation_code
        AND s.kind = ANY($3::text[])
        AND r.booking_date >= CURRENT_DATE - 1
        AND (r.customer_id = $1 OR ($2::text IS NOT NULL AND s.phone = $2))
        AND NOT EXISTS (SELECT 1 FROM public.aria_delivery_status e
                         WHERE e.reservation_code = s.reservation_code AND e.evento = s.kind AND e.destinatario = 'cliente')
        AND NOT EXISTS (SELECT 1 FROM public.aria_outbound_log o
                         WHERE o.reservation_code = s.reservation_code AND o.evento = s.kind AND o.desfecho = 'enviado')`,
    [p.customerId ?? null, p.phone ?? null, KINDS_LEMBRETE_CLIENTE],
  );
  return r.rowCount ?? 0;
}

/** As marcas de lembrete que pertencem ao CLIENTE (as da casa e as de evento não se reabrem aqui). */
export const KINDS_LEMBRETE_CLIENTE = ["2h", "briefing_24h", "6h_review", "pending_nudge", "pending_close"];

// ─── v20: o telefone do cliente ───────────────────────────────────────────────
//
// Quando o cliente pede o acompanhamento pelo WhatsApp (optIn.ts), o número que ESCREVEU fica
// ligado a ele (`aria_contact_consent.customer_id`). Esse número — provado, com WhatsApp — passa
// a valer antes do telefone da conta, que em 9 de 25 pedidos recentes era inválido ou fixo.
const TELEFONE_CLIENTE = `COALESCE((SELECT cc.phone FROM public.aria_contact_consent cc
                                   WHERE cc.customer_id = r.customer_id AND cc.tipo = 'cliente' AND cc.whatsapp_reservas
                                   ORDER BY cc.updated_at DESC LIMIT 1), u.phone)`;

// ─── Lembretes proativos (outbound) ──────────────────────────────────────────

export type ReminderRow = {
  reservation_code: string;
  restaurant_id?: string | null;
  restaurant_name: string | null;
  city: string | null;
  /** Endereço da casa (v16: véspera com endereço e botão de mapa). */
  address?: string | null;
  booking_date: string | Date;
  reservation_time: string | null;
  people: number | null;
  customer_phone: string | null;
  customer_name: string | null;
  /** v22: e-mail do pedido — canal de reserva quando o WhatsApp não é possível (só nas varreduras de pendência). */
  customer_email?: string | null;
  /** false = o fuso do restaurante não é um nome IANA que o Postgres reconheça. */
  tz_valido?: boolean;
  /** Fuso efetivamente usado para situar a reserva no tempo. */
  tz_usado?: string;
};

/**
 * Normaliza um valor de booking_status para comparação.
 *
 * O banco grava com inicial maiúscula ('Accept', 'Pending', 'Decline',
 * 'Declined (client)', 'In Treatment'); a configuração usa minúsculas. A
 * comparação antiga era `=`, sensível a caixa — o filtro não casava com nada e
 * as varreduras enviavam ZERO em silêncio. A normalização acontece aqui dentro,
 * nos dois lados da comparação, para que nenhum chamador possa errar de novo.
 */
function normalizarStatus(s: string): string {
  return s.trim().toLowerCase();
}

/** Status distintos realmente presentes em `reservations`, normalizados. */
export async function getDistinctBookingStatuses(): Promise<string[]> {
  const { rows } = await pool.query(
    `SELECT DISTINCT lower(btrim(booking_status)) AS s
       FROM public.reservations
      WHERE coalesce(btrim(booking_status), '') <> ''`,
  );
  return rows.map((r: { s: string }) => r.s);
}

/**
 * Reservas cujo horário cai dentro da janela [now+windowFromH, now+windowToH],
 * com booking_status em `statuses`, e que ainda não receberam um lembrete do
 * tipo `kind`. Usada pelo scheduler de lembrete (ex: "2h antes", só aceitas).
 *
 * FUSO: `booking_date` + `reservation_time` são hora LOCAL do restaurante, sem
 * fuso. O servidor roda em UTC. Comparar os dois direto (o que era feito antes)
 * errava o lembrete pela diferença entre UTC e o fuso da casa — em Paris, 2h,
 * que é exatamente a antecedência do lembrete: ele sairia na hora da reserva.
 * Agora a hora local é situada no fuso do próprio restaurante
 * (`db_restaurants.timezone`, preenchido em 100% dos publicados).
 * O LEFT JOIN em `pg_timezone_names` valida o fuso: nome desconhecido não
 * derruba a consulta (que `AT TIME ZONE` faria), vem marcado em `tz_valido`
 * para o chamador tratar em vez de enviar na hora errada.
 */
export async function getReservationsForReminder(
  kind: string,
  windowFromHours: number,
  windowToHours: number,
  statuses: string[] = ["confirmed"],
): Promise<ReminderRow[]> {
  const { rows } = await pool.query(
    `SELECT r.reservation_code, r.restaurant_id, d.name AS restaurant_name, d.city,
            d.address_of_establishment AS address,
            r.booking_date, r.reservation_time, r.people,
            ${TELEFONE_CLIENTE} AS customer_phone, u.name AS customer_name,
            (z.name IS NOT NULL) AS tz_valido,
            COALESCE(z.name, 'UTC') AS tz_usado
       FROM public.reservations r
       JOIN public.db_restaurants d ON r.restaurant_id = d.restaurant_id
       JOIN nextauth."User" u       ON r.customer_id = u.id
       LEFT JOIN pg_timezone_names z ON z.name = btrim(d.timezone)
       LEFT JOIN public.aria_reminders_sent s
              ON s.reservation_code = r.reservation_code AND s.kind = $1
      WHERE lower(btrim(r.booking_status)) = ANY($4::text[])
        AND ${TELEFONE_CLIENTE} IS NOT NULL
        AND s.id IS NULL
        AND ((r.booking_date + COALESCE(r.reservation_time, '00:00'::time))
               AT TIME ZONE COALESCE(z.name, 'UTC'))
              BETWEEN NOW() + ($2 || ' hours')::interval
                  AND NOW() + ($3 || ' hours')::interval
      ORDER BY r.booking_date ASC
      LIMIT 200`,
    [kind, String(windowFromHours), String(windowToHours), statuses.map(normalizarStatus)],
  );
  return rows;
}

export async function markReminderSent(
  reservationCode: string,
  kind: string,
  phone: string,
): Promise<void> {
  await pool.query(
    `INSERT INTO public.aria_reminders_sent (reservation_code, kind, phone)
     VALUES ($1, $2, $3)
     ON CONFLICT (reservation_code, kind) DO NOTHING`,
    [reservationCode, kind, phone],
  );
}

export type EventReservationRow = ReminderRow & {
  booking_status: string | null;
  reschedule_proposed_date: string | Date | null;
  reschedule_proposed_time: string | null;
};

/**
 * Uma reserva pelo código, com o que o template precisa. Usada pelo gatilho por
 * EVENTO (o n8n avisa "mudou de status" e a Aria lê aqui os dados) — o webhook
 * recebe apenas referências, nunca dados do cliente.
 */
export async function getReservationForEvent(
  reservationCode: string,
): Promise<EventReservationRow | null> {
  const { rows } = await pool.query(
    `SELECT r.reservation_code, r.restaurant_id, d.name AS restaurant_name, d.city,
            r.booking_date, r.reservation_time, r.people, r.booking_status,
            r.reschedule_proposed_date, r.reschedule_proposed_time,
            ${TELEFONE_CLIENTE} AS customer_phone, u.name AS customer_name,
            (z.name IS NOT NULL) AS tz_valido,
            COALESCE(z.name, 'UTC') AS tz_usado
       FROM public.reservations r
       JOIN public.db_restaurants d ON r.restaurant_id = d.restaurant_id
       LEFT JOIN nextauth."User" u  ON r.customer_id = u.id
       LEFT JOIN pg_timezone_names z ON z.name = btrim(d.timezone)
      WHERE r.reservation_code = $1
      LIMIT 1`,
    [reservationCode],
  );
  return rows[0] ?? null;
}

/**
 * Reserva o direito de enviar, de forma ATÔMICA (claim antes do envio).
 *
 * Retorna `true` se esta chamada ganhou o direito, `false` se outra já tinha
 * ganhado. O `UNIQUE (reservation_code, kind)` é quem decide, no servidor —
 * dois webhooks simultâneos do n8n para a mesma reserva não viram duas
 * mensagens ao cliente, e isso continua valendo se um dia houver mais de uma
 * réplica da Aria (uma trava em memória não sobreviveria a isso).
 */
export async function reservarEnvio(
  reservationCode: string,
  kind: string,
  phone: string,
): Promise<boolean> {
  const { rows } = await pool.query(
    `INSERT INTO public.aria_reminders_sent (reservation_code, kind, phone)
     VALUES ($1, $2, $3)
     ON CONFLICT (reservation_code, kind) DO NOTHING
     RETURNING id`,
    [reservationCode, kind, phone],
  );
  return rows.length > 0;
}

/**
 * Devolve o direito de enviar quando o envio FALHOU — sem isso, uma falha
 * transitória da Cloud API queimaria a notificação para sempre.
 * Só remove a própria marca de controle da Aria; não toca em dado de negócio.
 */
export async function liberarEnvio(reservationCode: string, kind: string): Promise<void> {
  await pool.query(
    `DELETE FROM public.aria_reminders_sent WHERE reservation_code = $1 AND kind = $2`,
    [reservationCode, kind],
  );
}

// ─── Fila de replay do WhatsApp (turno que falhou no modelo) ─────────────────

/** Guarda a mensagem cujo turno falhou. Blocos de mídia grandes são reduzidos ao texto. */
export async function savePendingWhatsApp(chatId: string, pushName: string | null, blocks: unknown[]): Promise<void> {
  let payload = blocks;
  if (JSON.stringify(blocks).length > 200_000) {
    payload = blocks.filter((b) => (b as { type?: string })?.type === "text");
    if (payload.length === 0) payload = [{ type: "text", text: "[mídia recebida enquanto o atendimento estava indisponível]" }];
  }
  await pool.query(
    `INSERT INTO public.aria_pending_whatsapp (chat_id, push_name, blocks) VALUES ($1, $2, $3::jsonb)`,
    [chatId, pushName, JSON.stringify(payload)],
  );
}

export type PendingWhatsApp = { id: number; chat_id: string; push_name: string | null; blocks: unknown[]; tentativas: number; created_at: Date };

/** Pendentes com até `maxAgeDays` dias e menos de `maxTentativas` tentativas, mais antigos primeiro. */
export async function loadPendingWhatsApp(maxAgeDays: number, maxTentativas: number): Promise<PendingWhatsApp[]> {
  const { rows } = await pool.query(
    `SELECT id, chat_id, push_name, blocks, tentativas, created_at
       FROM public.aria_pending_whatsapp
      WHERE created_at > NOW() - ($1 || ' days')::interval AND tentativas < $2
      ORDER BY created_at ASC LIMIT 50`,
    [String(maxAgeDays), maxTentativas],
  );
  return rows;
}

/** Reivindica a linha para uma tentativa (remove da fila; se falhar de novo, é regravada com tentativas+1). */
export async function claimPendingWhatsApp(id: number): Promise<PendingWhatsApp | null> {
  const { rows } = await pool.query(
    `DELETE FROM public.aria_pending_whatsapp WHERE id = $1 RETURNING id, chat_id, push_name, blocks, tentativas, created_at`,
    [id],
  );
  return rows[0] ?? null;
}

export async function requeuePendingWhatsApp(p: PendingWhatsApp): Promise<void> {
  await pool.query(
    `INSERT INTO public.aria_pending_whatsapp (chat_id, push_name, blocks, tentativas, created_at) VALUES ($1, $2, $3::jsonb, $4, $5)`,
    [p.chat_id, p.push_name, JSON.stringify(p.blocks), p.tentativas + 1, p.created_at],
  );
}

/**
 * Reservas paradas em aprovação há `hours`+ horas (watchdog PENDENTE_12H).
 * Só reservas cuja data ainda está no futuro e que ainda não geraram escalação
 * automática (dedup via aria_reminders_sent, kind = 'pending_watch').
 *
 * Só pendência VIVA: `expired_at IS NULL`. As 13.162 reservas vencidas de
 * 11/2024 a 08/2026 mantiveram o `booking_status = 'Pending'` de propósito
 * (para não quebrar site, n8n e painéis) — sem este filtro o watchdog abriria
 * escalação para todas elas. Comparação de status insensível a caixa: o banco
 * grava 'Pending', a configuração diz 'pending'.
 */
export async function getStalePendingReservations(
  hours: number,
  status: string,
): Promise<ReminderRow[]> {
  const { rows } = await pool.query(
    `SELECT r.reservation_code, r.restaurant_id, d.name AS restaurant_name, d.city,
            r.booking_date, r.reservation_time, r.people,
            u.phone AS customer_phone, u.name AS customer_name
       FROM public.reservations r
       JOIN public.db_restaurants d ON r.restaurant_id = d.restaurant_id
       LEFT JOIN nextauth."User" u  ON r.customer_id = u.id
       LEFT JOIN public.aria_reminders_sent s
              ON s.reservation_code = r.reservation_code AND s.kind = 'pending_watch'
      WHERE lower(btrim(r.booking_status)) = $2
        AND s.id IS NULL
        AND r.expired_at IS NULL
        AND r.created_date < NOW() - ($1 || ' hours')::interval
        AND r.booking_date >= CURRENT_DATE
      ORDER BY r.created_date ASC
      LIMIT 100`,
    [String(hours), normalizarStatus(status)],
  );
  return rows;
}

// ─── v16 (2026-09-30): pendências vivas que merecem uma palavra ──────────────
//
// As mensagens que faltavam: "seu pedido segue conosco" (cliente, 24 h depois),
// encerramento honesto (cliente, na véspera), lembrete à casa (24 h depois) e a
// agenda única de amanhã por casa. Todas só sobre pendência VIVA
// (`expired_at IS NULL`), cada uma no máximo uma vez (aria_reminders_sent).

const SELECT_PENDENCIA = `
  SELECT r.reservation_code, r.restaurant_id, d.name AS restaurant_name, d.city,
         d.address_of_establishment AS address,
         r.booking_date, r.reservation_time, r.people,
         ${TELEFONE_CLIENTE} AS customer_phone, u.name AS customer_name,
         u.email AS customer_email,
         (z.name IS NOT NULL) AS tz_valido,
         COALESCE(z.name, 'UTC') AS tz_usado
    FROM public.reservations r
    JOIN public.db_restaurants d ON r.restaurant_id = d.restaurant_id
    LEFT JOIN nextauth."User" u  ON r.customer_id = u.id
    LEFT JOIN pg_timezone_names z ON z.name = btrim(d.timezone)
    LEFT JOIN public.aria_reminders_sent s
           ON s.reservation_code = r.reservation_code AND s.kind = $1
   WHERE lower(btrim(r.booking_status)) = ANY($2::text[])
     AND r.expired_at IS NULL
     AND s.id IS NULL`;
// v22 (2026-10-22, plano B3): a pendência fala com o cliente por WhatsApp OU por e-mail — quem não tem
// telefone utilizável recebe a mesma carta pelo e-mail do pedido. Por isso a lista deixa de exigir telefone.
const CLIENTE_ALCANCAVEL = `(${TELEFONE_CLIENTE} IS NOT NULL OR u.email IS NOT NULL)`;
const HORA_LOCAL_DA_MESA = `((r.booking_date + COALESCE(r.reservation_time, '00:00'::time)) AT TIME ZONE COALESCE(z.name, 'UTC'))`;
// v26 (ADR-020): "casa marcada" olha a ligação casa⇄telefone quando ela existe (casaTelefones.ts).
const casaMarcada = async () => sqlCasaMarcada(await temTabelaLigacaoCasas(), "r");

/**
 * Pedido pendente há ≥ `minAgeHours`, com a mesa a ≥ `minHoursAhead`, ainda sem a marca `kind`.
 * Para o cliente (`soCasasMarcadas=false`) exige telefone; para a casa, exige casa marcada.
 */
export async function getPendingForNudge(
  kind: string,
  minAgeHours: number,
  minHoursAhead: number,
  statuses: string[],
  soCasasMarcadas = false,
): Promise<ReminderRow[]> {
  const { rows } = await pool.query(
    `${SELECT_PENDENCIA}
       AND r.created_date < NOW() - ($3 || ' hours')::interval
       AND ${HORA_LOCAL_DA_MESA} > NOW() + ($4 || ' hours')::interval
       AND ${soCasasMarcadas ? await casaMarcada() : CLIENTE_ALCANCAVEL}
     ORDER BY r.created_date ASC
     LIMIT 100`,
    [kind, statuses.map(normalizarStatus), String(minAgeHours), String(minHoursAhead)],
  );
  return rows;
}

/**
 * Pedido pendente com a mesa a no máximo `hoursBefore` (e a pelo menos 1 h), com ≥ `minAgeHours`
 * de vida: o encerramento honesto — "não conseguimos confirmar a tempo, não conte com ela".
 */
export async function getPendingForClose(
  kind: string,
  hoursBefore: number,
  minAgeHours: number,
  statuses: string[],
): Promise<ReminderRow[]> {
  const { rows } = await pool.query(
    `${SELECT_PENDENCIA}
       AND ${CLIENTE_ALCANCAVEL}
       AND r.created_date < NOW() - ($3 || ' hours')::interval
       AND ${HORA_LOCAL_DA_MESA} BETWEEN NOW() + interval '1 hour' AND NOW() + ($4 || ' hours')::interval
     ORDER BY r.booking_date ASC, r.reservation_time ASC NULLS LAST
     LIMIT 100`,
    [kind, statuses.map(normalizarStatus), String(minAgeHours), String(hoursBefore)],
  );
  return rows;
}

export type AgendaRow = {
  restaurant_id: string;
  restaurant_name: string | null;
  city: string | null;
  booking_date: string | Date;
  reservation_code: string;
  reservation_time: string | null;
  people: number | null;
  customer_name: string | null;
};

/** Código sintético da agenda de uma casa num dia — o mesmo que o SQL abaixo monta. */
export function codigoAgenda(restaurantId: string, ymd: string): string {
  return `AG${restaurantId}-${ymd.replace(/-/g, "")}`;
}

/**
 * Mesas ACEITAS de amanhã (dia local da casa), nas casas marcadas, a partir de `localHour` da
 * véspera. Uma agenda por casa e dia: a marca é o código sintético `AG<casa>-<AAAAMMDD>`.
 * Só casas com fuso válido: sem fuso não se sabe quando é "amanhã".
 */
export async function getAgendaAmanhaCasas(localHour: number, statuses: string[]): Promise<AgendaRow[]> {
  const { rows } = await pool.query(
    `SELECT r.restaurant_id, d.name AS restaurant_name, d.city, r.booking_date, r.reservation_code,
            r.reservation_time, r.people, u.name AS customer_name
       FROM public.reservations r
       JOIN public.db_restaurants d ON r.restaurant_id = d.restaurant_id
       JOIN pg_timezone_names z ON z.name = btrim(d.timezone)
       LEFT JOIN nextauth."User" u  ON r.customer_id = u.id
      WHERE lower(btrim(r.booking_status)) = ANY($1::text[])
        AND r.booking_date = (NOW() AT TIME ZONE z.name)::date + 1
        AND EXTRACT(HOUR FROM (NOW() AT TIME ZONE z.name)) >= $2::int
        AND ${await casaMarcada()}
        AND NOT EXISTS (SELECT 1 FROM public.aria_reminders_sent s
                         WHERE s.kind = 'venue_agenda'
                           AND s.reservation_code = 'AG' || r.restaurant_id || '-' || to_char(r.booking_date, 'YYYYMMDD'))
      ORDER BY r.restaurant_id, r.reservation_time ASC NULLS LAST
      LIMIT 500`,
    [statuses.map(normalizarStatus), localHour],
  );
  return rows;
}

// ─── Uso de tokens / custo por turno ─────────────────────────────────────────

export type LlmUsageInput = {
  chatId: string | null;
  model: string;
  apiCalls: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
};

/** Persiste o consumo de tokens de um turno do agente (observabilidade de custo). */
export async function recordLlmUsage(u: LlmUsageInput): Promise<void> {
  await pool.query(
    `INSERT INTO public.aria_llm_usage
       (chat_id, model, api_calls, input_tokens, output_tokens,
        cache_creation_tokens, cache_read_tokens)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      u.chatId,
      u.model,
      u.apiCalls,
      u.inputTokens,
      u.outputTokens,
      u.cacheCreationTokens,
      u.cacheReadTokens,
    ],
  );
}

// ─── Emails pendentes (à prova de restart) ──────────────────────────────────
// No modo n8n o webhook responde 200 na hora e o turno fica só em memória —
// um restart no meio descartava o email em silêncio. Cada email aceito é
// persistido aqui e removido quando o turno completa; no boot, os pendentes
// são reenfileirados. Payload compacto (texto + contexto de resposta, sem
// anexos) — perder um anexo num restart é aceitável; perder o email, não.

export type PendingEmailRecord = {
  pushName: string | null;
  text: string;
  ctx: Record<string, unknown>; // ReplyContext serializado (emailChannel.ts)
};

export async function savePendingEmail(chatId: string, record: PendingEmailRecord): Promise<void> {
  await pool.query(
    `INSERT INTO public.aria_pending_emails (chat_id, payload) VALUES ($1, $2::jsonb)`,
    [chatId, JSON.stringify(record)],
  );
}

export async function clearPendingEmails(chatId: string): Promise<void> {
  await pool.query(`DELETE FROM public.aria_pending_emails WHERE chat_id = $1`, [chatId]);
}

export async function loadPendingEmails(
  maxAgeDays: number,
): Promise<Array<{ chatId: string; record: PendingEmailRecord }>> {
  // Descarta os velhos demais (não responder backlog antigo) e devolve, por
  // conversa, apenas o registro MAIS RECENTE (o contexto de resposta certo).
  // Nada sai da fila em silêncio (ADR-014): o que passou do prazo vira escalação ATRASADO,
  // com a idade e o remetente, para um humano responder — só então é removido.
  try {
    const dias = String(Math.max(1, maxAgeDays));
    const { rows: velhos } = await pool.query(
      `SELECT chat_id, MAX(created_at) AS ultimo, COUNT(*)::int AS n
         FROM public.aria_pending_emails
        WHERE created_at < now() - ($1 || ' days')::interval
        GROUP BY chat_id`,
      [dias],
    );
    for (const v of velhos) {
      const horas = Math.round((Date.now() - new Date(v.ultimo).getTime()) / 3600000);
      await pool
        .query(
          `INSERT INTO public.aria_escalations (tag, summary, phone, reservation_code)
           VALUES ('ATRASADO', $1, $2, NULL)`,
          [`E-mail sem resposta há ${horas}h (${v.n} mensagem(ns)) — a Aria não processou a tempo; responder por humano`, String(v.chat_id)],
        )
        .catch(() => {});
      console.warn(`[email] pendente atrasado escalado (ATRASADO): ${String(v.chat_id).replace(/^(email:.{2})[^@]*/, "$1***")} · ${horas}h`);
    }
    await pool.query(`DELETE FROM public.aria_pending_emails WHERE created_at < now() - ($1 || ' days')::interval`, [dias]);
  } catch {
    /* fila indisponível: replay segue com o que der */
  }
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (chat_id) chat_id, payload
       FROM public.aria_pending_emails
      ORDER BY chat_id, created_at DESC`,
  );
  return rows.map((r) => ({ chatId: String(r.chat_id), record: r.payload as PendingEmailRecord }));
}

// ─────────────────────────────────────────────────────────────────────────────

// generateReservationCode() removida em 2026-09-21 junto com createReservation:
// a Aria não cria reservas — só a plataforma o faz.

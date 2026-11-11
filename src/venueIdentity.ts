/**
 * venueIdentity.ts — descobre se um número de WhatsApp é de um estabelecimento marcado (banco).
 */

import { getCasasDoNumero, pool } from "./db.js";
import { escolherCasaPrincipal } from "./casaTelefones.js";
import { montarAvisoEstabelecimento, type CasaIdentificada, type PedidoPendente } from "./venueIdentityRegra.js";

/**
 * A casa de um número — e, desde a v26 (ADR-020), as OUTRAS casas que o mesmo número atende
 * (`outras`), para o aviso de sistema dizer ao modelo que o parceiro fala por um grupo.
 */
export async function identificarEstabelecimento(phoneE164: string): Promise<CasaIdentificada | null> {
  try {
    const escolha = escolherCasaPrincipal(await getCasasDoNumero(phoneE164));
    if (!escolha) return null;
    const paraCasa = (c: { restaurant_id: string | null; nome: string | null; cidade: string | null }): CasaIdentificada => ({
      restaurantId: String(c.restaurant_id),
      nome: c.nome ?? "estabelecimento",
      cidade: c.cidade,
    });
    const casa = paraCasa(escolha.principal);
    if (escolha.outras.length) casa.outras = escolha.outras.map(paraCasa);
    return casa;
  } catch (err) {
    console.warn("[venue] identificação falhou:", err instanceof Error ? err.message : err);
    return null;
  }
}

export async function pendentesDaCasa(restaurantId: string): Promise<PedidoPendente[]> {
  try {
    const { rows } = await pool.query<PedidoPendente>(
      `SELECT reservation_code, booking_date, reservation_time, people
         FROM public.reservations
        WHERE restaurant_id = $1 AND expired_at IS NULL
          AND lower(btrim(booking_status)) IN ('pending', 'in treatment')
          AND booking_date >= CURRENT_DATE
        ORDER BY booking_date ASC, reservation_time ASC NULLS LAST
        LIMIT 5`,
      [restaurantId],
    );
    return rows;
  } catch {
    return [];
  }
}

/** O remetente de e-mail é a casa do catálogo (e-mail de reservas)? Devolve a casa ou null. */
export async function identificarEstabelecimentoPorEmail(email: string): Promise<CasaIdentificada | null> {
  try {
    const { rows } = await pool.query<{ restaurant_id: string; nome: string | null; cidade: string | null }>(
      `SELECT restaurant_id, name AS nome, city AS cidade FROM public.db_restaurants
        WHERE email_for_reservations IS NOT NULL AND lower(email_for_reservations) = lower($1)
        ORDER BY published DESC LIMIT 1`,
      [email.trim()],
    );
    const r = rows[0];
    return r ? { restaurantId: r.restaurant_id, nome: r.nome ?? "estabelecimento", cidade: r.cidade } : null;
  } catch (err) {
    console.warn("[venue] identificação por e-mail falhou:", err instanceof Error ? err.message : err);
    return null;
  }
}

/** Texto do aviso de sistema para o turno, ou null se o número não é de estabelecimento. */
export async function avisoSeEstabelecimento(phoneE164: string): Promise<string | null> {
  const casa = await identificarEstabelecimento(phoneE164);
  if (!casa) return null;
  // v26: o número fala por todas as suas casas — os pendentes de cada uma entram no aviso.
  const pendentes: PedidoPendente[] = [];
  for (const c of [casa, ...(casa.outras ?? [])]) pendentes.push(...(await pendentesDaCasa(c.restaurantId)));
  return montarAvisoEstabelecimento(casa, pendentes);
}

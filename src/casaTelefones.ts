/**
 * casaTelefones.ts — um telefone pode receber os avisos de reserva por VÁRIAS casas (ADR-020, v26).
 *
 * Caso de 10/11/2026: GIULIA (250029), KALAMATA (281656) e YACATAN (250091) são do mesmo grupo e
 * atendem o WhatsApp +33 6 26 12 38 71. A chave de `aria_contact_consent` é o telefone, então só
 * uma casa cabia na linha; as outras duas ficaram sem aviso.
 *
 * Modelo (ADR-020): a ligação casa⇄telefone vive na tabela `aria_venue_phones`
 * (chave `(restaurant_id, phone)`); `aria_contact_consent` continua sendo a identidade do NÚMERO —
 * o "PARAR" (`outbound_opted_out`) e a lista de bloqueio (`whatsapp_indisponivel`) são do telefone e,
 * por isso, valem para todas as casas que ele atende. A linha legada (`restaurant_id` em
 * `aria_contact_consent`) continua valendo onde não houver ligação para o mesmo par.
 *
 * Este módulo é PURO (sem banco): monta o SQL das duas fontes e decide quem recebe. O `db.ts`
 * descobre se a tabela de ligação já existe (`to_regclass`) e escolhe a consulta — enquanto a
 * DDL não for aplicada pela porta única, tudo continua exatamente como na v25.
 */

import { decidirEnvioWhatsApp, type DecisaoConsentimento } from "./consentRegra.js";

export const TABELA_LIGACAO = "public.aria_venue_phones";

/** Linha de destinatário de uma casa, já com as travas do telefone (vindas de aria_contact_consent). */
export interface LinhaDestinatarioCasa {
  phone: string;
  idioma: string | null;
  /** País da casa no catálogo (ISO-2) — desempata número ambíguo (v22). */
  pais?: string | null;
  whatsapp_reservas: boolean;
  outbound_opted_out: boolean;
  whatsapp_indisponivel?: boolean | null;
  /** De onde veio a marcação: ligação explícita (aria_venue_phones) ou linha legada (restaurant_id em aria_contact_consent). */
  origem: "ligacao" | "legado";
}

/**
 * SQL dos destinatários de uma casa (`$1` = restaurant_id). Colunas: phone, idioma, pais,
 * whatsapp_reservas, outbound_opted_out, whatsapp_indisponivel, origem.
 *
 * Com a tabela de ligação: UNION da ligação explícita com a linha legada — a ligação vence para o
 * mesmo par (casa, telefone); as travas do telefone vêm SEMPRE de aria_contact_consent (por phone).
 * Sem a tabela: a consulta da v25, intacta.
 */
export function sqlDestinatariosCasa(comLigacao: boolean): string {
  if (!comLigacao) {
    return `SELECT c.phone, c.idioma, upper(btrim(d.country_code)) AS pais,
                   c.whatsapp_reservas, COALESCE(c.outbound_opted_out, false) AS outbound_opted_out,
                   c.whatsapp_indisponivel, 'legado'::text AS origem
              FROM public.aria_contact_consent c
              LEFT JOIN public.db_restaurants d ON d.restaurant_id = c.restaurant_id
             WHERE c.tipo = 'estabelecimento' AND c.restaurant_id = $1
             ORDER BY c.updated_at DESC`;
  }
  return `SELECT x.phone, x.idioma, x.pais, x.whatsapp_reservas, x.outbound_opted_out, x.whatsapp_indisponivel, x.origem
            FROM (
              SELECT v.phone, COALESCE(v.idioma, c.idioma) AS idioma, upper(btrim(d.country_code)) AS pais,
                     v.whatsapp_reservas, COALESCE(c.outbound_opted_out, false) AS outbound_opted_out,
                     c.whatsapp_indisponivel, 'ligacao'::text AS origem, v.updated_at
                FROM ${TABELA_LIGACAO} v
                JOIN public.aria_contact_consent c ON c.phone = v.phone
                LEFT JOIN public.db_restaurants d ON d.restaurant_id = v.restaurant_id
               WHERE v.restaurant_id = $1
              UNION ALL
              SELECT c.phone, c.idioma, upper(btrim(d.country_code)) AS pais,
                     c.whatsapp_reservas, COALESCE(c.outbound_opted_out, false) AS outbound_opted_out,
                     c.whatsapp_indisponivel, 'legado'::text AS origem, c.updated_at
                FROM public.aria_contact_consent c
                LEFT JOIN public.db_restaurants d ON d.restaurant_id = c.restaurant_id
               WHERE c.tipo = 'estabelecimento' AND c.restaurant_id = $1
                 AND NOT EXISTS (SELECT 1 FROM ${TABELA_LIGACAO} v2
                                  WHERE v2.restaurant_id = c.restaurant_id AND v2.phone = c.phone)
            ) x
           ORDER BY x.updated_at DESC`;
}

/**
 * Fragmento `EXISTS (…)` — "a casa da reserva `r` tem ao menos um número que recebe". Usado nas
 * varreduras (lembrete de 24 h à casa, agenda de amanhã). Mesmas travas da consulta de destinatários.
 */
export function sqlCasaMarcada(comLigacao: boolean, aliasReserva = "r"): string {
  const legado = `EXISTS (SELECT 1 FROM public.aria_contact_consent c
                       WHERE c.restaurant_id = ${aliasReserva}.restaurant_id AND c.tipo = 'estabelecimento'
                         AND c.whatsapp_reservas AND COALESCE(c.outbound_opted_out, false) = false
                         AND COALESCE(c.whatsapp_indisponivel, false) = false)`;
  if (!comLigacao) return legado;
  const ligacao = `EXISTS (SELECT 1 FROM ${TABELA_LIGACAO} v
                       JOIN public.aria_contact_consent c ON c.phone = v.phone
                       WHERE v.restaurant_id = ${aliasReserva}.restaurant_id AND v.whatsapp_reservas
                         AND COALESCE(c.outbound_opted_out, false) = false
                         AND COALESCE(c.whatsapp_indisponivel, false) = false)`;
  // A linha legada só conta se não houver ligação explícita para o mesmo par (a ligação vence, inclusive para desligar).
  const legadoSemLigacao = legado.replace(
    "AND COALESCE(c.whatsapp_indisponivel, false) = false)",
    `AND COALESCE(c.whatsapp_indisponivel, false) = false
                         AND NOT EXISTS (SELECT 1 FROM ${TABELA_LIGACAO} v2 WHERE v2.restaurant_id = c.restaurant_id AND v2.phone = c.phone))`,
  );
  return `(${ligacao} OR ${legadoSemLigacao})`;
}

/**
 * SQL das casas que um NÚMERO atende (`$1` = phone E.164). Colunas: restaurant_id, nome, cidade, origem.
 * Ordem: a linha legada primeiro (é a "casa principal" que já existia), depois as ligações por data.
 */
export function sqlCasasDoNumero(comLigacao: boolean): string {
  const legado = `SELECT c.restaurant_id, d.name AS nome, d.city AS cidade, 'legado'::text AS origem, 0 AS ordem, c.updated_at
                    FROM public.aria_contact_consent c
                    LEFT JOIN public.db_restaurants d ON d.restaurant_id = c.restaurant_id
                   WHERE c.phone = $1 AND c.tipo = 'estabelecimento' AND c.restaurant_id IS NOT NULL`;
  if (!comLigacao) return `SELECT restaurant_id, nome, cidade, origem FROM (${legado}) x LIMIT 1`;
  return `SELECT restaurant_id, nome, cidade, origem FROM (
            ${legado}
            UNION ALL
            SELECT v.restaurant_id, d.name AS nome, d.city AS cidade, 'ligacao'::text AS origem, 1 AS ordem, v.updated_at
              FROM ${TABELA_LIGACAO} v
              LEFT JOIN public.db_restaurants d ON d.restaurant_id = v.restaurant_id
             WHERE v.phone = $1 AND v.whatsapp_reservas
          ) x
          ORDER BY ordem, updated_at DESC`;
}

/** Máximo de números por casa a que um evento é enviado (inalterado desde a v12). */
export const MAX_DESTINATARIOS_POR_CASA = 3;

export type DestinatarioCasa = { phone: string; idioma: string | null; pais?: string | null; origem: "ligacao" | "legado" };

/**
 * Quem recebe, dado o que o banco devolveu: aplica a regra única de envio (`decidirEnvioWhatsApp`)
 * a cada linha, tira repetições de número (a ligação vence a linha legada) e corta no teto.
 * As travas do telefone bloqueiam o número em TODAS as casas — a decisão só olha a linha, que já
 * carrega `outbound_opted_out` e `whatsapp_indisponivel` do telefone.
 */
export function filtrarDestinatariosCasa(linhas: LinhaDestinatarioCasa[]): DestinatarioCasa[] {
  const vistos = new Set<string>();
  const saida: DestinatarioCasa[] = [];
  const ordenadas = [...linhas].sort((a, b) => (a.origem === b.origem ? 0 : a.origem === "ligacao" ? -1 : 1));
  for (const l of ordenadas) {
    if (vistos.has(l.phone)) continue;
    vistos.add(l.phone);
    const d: DecisaoConsentimento = decidirEnvioWhatsApp(l);
    if (!d.ok) continue;
    saida.push({ phone: l.phone, idioma: d.idioma, pais: l.pais ?? null, origem: l.origem });
    if (saida.length >= MAX_DESTINATARIOS_POR_CASA) break;
  }
  return saida;
}

export interface CasaDoNumero {
  restaurant_id: string | null;
  nome: string | null;
  cidade: string | null;
  origem: "ligacao" | "legado";
}

/**
 * Casa principal e as demais casas de um número. A principal é a linha legada (a que já existia
 * antes da ligação) ou, sem ela, a ligação mais recente. Tira repetições de casa.
 */
export function escolherCasaPrincipal(casas: CasaDoNumero[]): { principal: CasaDoNumero; outras: CasaDoNumero[] } | null {
  const validas = casas.filter((c) => !!c.restaurant_id);
  if (validas.length === 0) return null;
  const vistas = new Set<string>();
  const unicas: CasaDoNumero[] = [];
  for (const c of validas) {
    const id = String(c.restaurant_id);
    if (vistas.has(id)) continue;
    vistas.add(id);
    unicas.push(c);
  }
  const principal = unicas.find((c) => c.origem === "legado") ?? unicas[0];
  return { principal, outras: unicas.filter((c) => c !== principal) };
}

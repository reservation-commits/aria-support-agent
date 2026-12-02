import type Anthropic from "@anthropic-ai/sdk";
import {
  findBookingLinkByName,
  findReservationByCode,
  findReservationsByEmail,
  findReservationsByPhone,
  findRestaurantsNear,
  findUser,
  getRestaurantsByIds,
  getCustomerProfile,
  getRestaurantInfo,
  getRestaurantOpeningHours,
  getRestaurantWithLocation,
  logAttendanceEvent,
  logEscalation,
  runReadOnlyQuery,
  setOutboundConsent,
  saveExperienceReview,
  searchReservations,
  searchRestaurants,
  upsertCustomerProfile,
} from "./db.js";
import { validarDataCompromisso } from "./compromissoRegra.js";
import { registrarCompromisso } from "./compromissosDb.js";
import { logToolCall, logMessage } from "./dashboard/logger.js";
import { emailDomainMatches, fetchReservation, manageReservation } from "./platformReservation.js";
import { publish } from "./dashboard/events.js";
import {
  sendCtaUrl,
  sendInteractiveButtons,
  sendInteractiveList,
  sendLocation,
} from "./whatsapp.js";
import { sanitizeReply, motivoDeBloqueio, outboundGate } from "./format.js";
// v28 (ADR-022): ficha da reserva à casa, carta de recusa ao cliente, identidade da casa no WhatsApp, registro de saída.
import { clienteDaReserva, marcarPrefCasa } from "./db.js";
import { fichaReservaParaCasa, cartaRecusaAoCliente, limparMotivo } from "./fichaReserva.js";
import { identificarEstabelecimento } from "./venueIdentity.js";
import { enviarEmailProativo } from "./emailChannel.js";
import { registrarSaida } from "./outboundLog.js";
import { languageForPhone, type BaseLang } from "./locale.js";
import { config } from "./config.js";

/**
 * v28 (ADR-022 §4): a casa recusou — o cliente recebe o motivo que a casa deu, pelo e-mail dele, no idioma dele.
 * Texto fixo (fichaReserva.ts) e porta de saída antes de sair. Nunca lança: falha vira registro.
 */
async function avisarClienteDaRecusa(code: string, motivo: string, reservaPlataforma: { restaurant?: { name?: string }; date: string; time: string }): Promise<{ enviado: boolean; motivo?: string }> {
  try {
    const c = await clienteDaReserva(code);
    const to = String(c?.customer_email ?? "").trim().toLowerCase();
    if (!c || !to.includes("@")) {
      await registrarSaida({ origem: "atendimento", desfecho: "sem_email_cliente", evento: "recusa_casa:email", reservationCode: code, motivo: "cliente sem e-mail no cadastro" });
      return { enviado: false, motivo: "cliente sem e-mail" };
    }
    if (!config.email.enabled) {
      await registrarSaida({ origem: "atendimento", desfecho: "canal_desligado", evento: "recusa_casa:email", reservationCode: code, motivo: "EMAIL_ENABLED=false" });
      return { enviado: false, motivo: "canal de e-mail desligado" };
    }
    const idioma: BaseLang = languageForPhone(String(c.customer_phone ?? ""), "en");
    const carta = cartaRecusaAoCliente(idioma, {
      nome: String(c.customer_name ?? "").trim().split(/\s+/)[0] || "",
      restaurante: c.restaurant_name ?? reservaPlataforma.restaurant?.name ?? "",
      data: c.booking_date || reservaPlataforma.date,
      hora: (c.reservation_time ?? reservaPlataforma.time ?? "").slice(0, 5),
      motivo,
      linkAlternativas: `${process.env.TWK_SITE_URL ?? "https://theworldkeys.com"}/users/reservations`,
    });
    const porta = outboundGate(carta.corpo);
    if (!porta.ok) {
      await registrarSaida({ origem: "atendimento", desfecho: "retida_portao", evento: "recusa_casa:email", reservationCode: code, motivo: porta.motivo, locale: idioma });
      return { enviado: false, motivo: `retida pela porta: ${porta.motivo}` };
    }
    const ok = await enviarEmailProativo({ to, subject: carta.assunto, threadId: null, messageIdHeader: null, references: null, gmailMessageId: null, mailbox: config.email.address }, carta.corpo, idioma);
    await registrarSaida({ origem: "atendimento", desfecho: ok ? "enviado" : "falha_envio", evento: "recusa_casa:email", reservationCode: code, motivo: ok ? `motivo da casa: ${motivo.slice(0, 120)}` : "envio falhou", locale: idioma, template: "email" });
    return { enviado: ok, motivo: ok ? undefined : "envio falhou" };
  } catch (err) {
    const m = err instanceof Error ? err.message : String(err);
    await registrarSaida({ origem: "atendimento", desfecho: "erro", evento: "recusa_casa:email", reservationCode: code, motivo: m.slice(0, 200) }).catch(() => {});
    return { enviado: false, motivo: m };
  }
}

/**
 * Texto que sai por uma tool send_* (lista, botões, CTA) chega ao aparelho antes
 * da resposta final e não era filtrado por nada além do sanitizador. Recusar a
 * tool devolve o controle ao modelo; enviar seria irreversível.
 */
function recusaSeNotaInterna(texto: string): { ok: false; error: string } | null {
  if (!texto) return null;
  const motivo = motivoDeBloqueio(texto);
  if (!motivo) return null;
  console.warn(`[tools] corpo de mensagem rica barrado — ${motivo}`);
  return { ok: false, error: `Este texto não pode ser enviado ao cliente (${motivo}). Escreva uma mensagem dirigida a ele, no idioma dele, sem relato de ação interna.` };
}
import {
  buildMapsLink,
  computeRoute,
  geocodeAddress,
  lookupAddress,
  type TravelMode,
} from "./maps.js";
import { contactKey, resolveProfileKey, type AgentIdentity } from "./identity.js";
import { hybridDiscover } from "./embeddings.js";

export { tools } from "./toolSchemas.js";

export type ToolResult = { ok: true; data: unknown } | { ok: false; error: string };

export async function runTool(
  name: string,
  input: Record<string, unknown>,
  identity: AgentIdentity | null = null,
): Promise<ToolResult> {
  const startedAt = Date.now();
  const result = await _execTool(name, input, identity);
  const latencyMs = Date.now() - startedAt;

  // Persist for dashboard analytics + emit live event. Best-effort, never throws.
  void logToolCall({
    chatId: contactKey(identity),
    toolName: name,
    input,
    outputSummary: result.ok
      ? safeStringify(result.data).slice(0, 1000)
      : `ERROR: ${result.error}`,
    success: result.ok,
    errorMessage: result.ok ? null : result.error,
    latencyMs,
  });

  // Special: surface escalations to live event stream with full context.
  if (name === "escalate_to_human" && result.ok) {
    publish({
      kind: "escalation",
      // A identidade do servidor é a fonte de verdade; o telefone digitado pelo
      // modelo é só fallback (ex.: escalação B2B citando um terceiro).
      chat: contactKey(identity) ?? (input.customer_phone as string | undefined) ?? null,
      tag: String(input.tag ?? "UNKNOWN"),
      summary: String(input.summary ?? ""),
      at: new Date().toISOString(),
    });
  }

  return result;
}

/**
 * Calcula a hora de SAIR a partir do horário de chegada (HH:MM), do tempo de
 * viagem (segundos) e de uma margem de segurança (min). Aritmética de relógio
 * pura — sem fuso (chegada e saída estão no mesmo relógio local).
 */
function computeDeparture(
  arrivalHHMM: string,
  durationSeconds: number,
  bufferMin: number,
): { suggested_departure: string; crossedMidnight: boolean } | null {
  const m = /^(\d{1,2}):(\d{2})/.exec(arrivalHHMM.trim());
  if (!m) return null;
  const arrivalMin = Number(m[1]) * 60 + Number(m[2]);
  const depMin = arrivalMin - Math.ceil(durationSeconds / 60) - Math.max(0, bufferMin);
  const norm = ((depMin % 1440) + 1440) % 1440;
  const hh = String(Math.floor(norm / 60)).padStart(2, "0");
  const mm = String(norm % 60).padStart(2, "0");
  return { suggested_departure: `${hh}:${mm}`, crossedMidnight: depMin < 0 };
}

/**
 * Recusa estruturada quando uma tool de lookup exigiria confiar em identidade
 * digitada pelo MODELO (email/telefone/nome). Devolvida como dado (ok:true)
 * para o modelo explicar ao cliente o caminho correto (ex.: código da reserva).
 */
function identityRefusal(reason: string): ToolResult {
  return { ok: true, data: { refused: true, reason } };
}

function safeStringify(x: unknown): string {
  try {
    return JSON.stringify(x);
  } catch {
    return "[unserializable]";
  }
}

async function _execTool(
  name: string,
  input: Record<string, unknown>,
  identity: AgentIdentity | null,
): Promise<ToolResult> {
  // A identidade do cliente é a fonte de verdade do SERVIDOR (telefone do
  // WhatsApp ou remetente do email), nunca o que o modelo digitou. Isso impede
  // lookup do perfil/reservas de OUTRO cliente e elimina falha silenciosa.
  const trustedPhone = identity?.phone ?? null;
  const trustedEmail = identity?.email ?? null;
  // Chave do perfil acumulativo: telefone → telefone do cadastro (por email) →
  // chave sintética "email:<addr>". Cliente multicanal compartilha o perfil.
  const profileKey = identity ? await resolveProfileKey(identity) : null;
  // Destino WhatsApp para as tools send_* (a Graph API espera sem o "+").
  const waTo =
    identity?.channel === "whatsapp" && identity.phone
      ? identity.phone.replace(/^\+/, "")
      : null;

  try {
    switch (name) {
      case "find_reservation_by_code": {
        const rows = await findReservationByCode(String(input.code));
        return { ok: true, data: rows };
      }
      case "find_reservations_by_email": {
        // Só o e-mail confiável do canal — nunca o digitado pelo modelo. No
        // WhatsApp (sem e-mail confiável) o fluxo é o código da reserva (bearer).
        if (!trustedEmail) {
          return identityRefusal(
            "Consulta por e-mail indisponível neste canal. Peça o código da reserva ao cliente e use find_reservation_by_code.",
          );
        }
        const rows = await findReservationsByEmail(trustedEmail);
        return { ok: true, data: rows };
      }
      case "find_reservations_by_phone": {
        const rows = await findReservationsByPhone(trustedPhone ?? String(input.phone));
        return { ok: true, data: rows };
      }
      case "get_restaurant_opening_hours": {
        const rows = await getRestaurantOpeningHours({
          restaurantId: input.restaurant_id as string | undefined,
          slug: input.slug as string | undefined,
        });
        return { ok: true, data: rows };
      }
      case "get_restaurant_info": {
        const rows = await getRestaurantInfo(String(input.restaurant_id));
        return { ok: true, data: rows };
      }
      case "get_customer_profile": {
        const profile = await getCustomerProfile(profileKey ?? String(input.phone));
        return { ok: true, data: profile ?? { empty: true } };
      }
      case "update_customer_profile": {
        const updated = await upsertCustomerProfile({
          customerPhone: profileKey ?? String(input.phone),
          allergies: input.allergies as string[] | undefined,
          dietaryRestrictions: input.dietary_restrictions as string[] | undefined,
          cuisinePreferences: input.cuisine_preferences as string[] | undefined,
          cuisineDislikes: input.cuisine_dislikes as string[] | undefined,
          priceRange: input.price_range as string | undefined,
          specialNeeds: input.special_needs as string | undefined,
          notes: input.notes as string | undefined,
        });
        return { ok: true, data: updated };
      }
      // cancel_reservation removido intencionalmente:
      // o agente redireciona o cliente para theworldkeys.com/users/reservations.
      // As funções de escrita direta em `reservations` foram REMOVIDAS de db.ts em
      // 2026-09-21 (auditoria): eram código morto com poder de escrita, e o ADR-004
      // manda que só a plataforma escreva em reservas — ver manage_reservation.
      case "search_reservations": {
        // Filtros que identificam o CLIENTE (nome/email/telefone) são forçados
        // à identidade confiável do canal — nunca aos valores do modelo.
        const wantsCustomerFilter =
          input.customer_name != null ||
          input.customer_email != null ||
          input.customer_phone != null;
        if (wantsCustomerFilter && !trustedEmail && !trustedPhone) {
          return identityRefusal(
            "Busca por dados do cliente exige a identidade confiável do canal ou o código da reserva (find_reservation_by_code).",
          );
        }
        const rows = await searchReservations({
          customerName: undefined,
          customerEmail: wantsCustomerFilter ? (trustedEmail ?? undefined) : undefined,
          customerPhone: wantsCustomerFilter ? (trustedPhone ?? undefined) : undefined,
          reservationCode: input.reservation_code as string | undefined,
          restaurantName: input.restaurant_name as string | undefined,
          dateFrom: input.date_from as string | undefined,
          dateTo: input.date_to as string | undefined,
          status: input.status as string | undefined,
          limit: input.limit as number | undefined,
        });
        return { ok: true, data: rows };
      }
      case "search_restaurants": {
        const rows = await searchRestaurants({
          city: input.city as string | undefined,
          country: input.country as string | undefined,
          nameQuery: input.name_query as string | undefined,
          cuisine: input.cuisine as string | undefined,
          limit: input.limit as number | undefined,
        });
        return { ok: true, data: rows };
      }
      case "discover_restaurants": {
        // Híbrido: full-text + semântica (embeddings) fundidos por RRF. Com
        // embeddings desligados, hybridDiscover devolve exatamente o full-text.
        const rows = await hybridDiscover({
          query: String(input.query ?? ""),
          city: input.city as string | undefined,
          country: input.country as string | undefined,
          limit: input.limit as number | undefined,
        });
        return { ok: true, data: rows };
      }
      case "find_restaurants_near": {
        const rows = await findRestaurantsNear({
          latitude: Number(input.client_latitude),
          longitude: Number(input.client_longitude),
          city: input.city as string | undefined,
          cuisine: input.cuisine as string | undefined,
          maxDistanceKm: input.max_distance_km as number | undefined,
          onlyOpen: input.only_open === true,
          limit: input.limit as number | undefined,
        });
        // Round distance to 1 decimal for cleaner model output, and trim payload.
        const trimmed = rows.map((r) => ({
          restaurant_id: r.restaurant_id,
          name: r.name,
          city: r.city,
          country: r.country,
          slug: r.slug,
          address: r.address,
          latitude: r.latitude,
          longitude: r.longitude,
          price_range_id: r.price_range_id,
          site_url: r.site_url,
          url_page_twk: r.url_page_twk,
          distance_km: Number(Number(r.distance_km).toFixed(1)),
          today_hours: r.today_hours,
          open_now: r.open_now,
        }));
        return { ok: true, data: trimmed };
      }
      case "get_booking_link_by_name": {
        const rows = await findBookingLinkByName(String(input.name ?? ""), input.city as string | undefined);
        return { ok: true, data: rows };
      }
      case "get_restaurant_booking_link": {
        const r = await getRestaurantWithLocation(String(input.restaurant_id));
        if (!r) return { ok: false, error: "Restaurante não encontrado." };

        // Use the EXACT url_page_twk column. Never invent or build a URL.
        const url = (r.url_page_twk as string | null)?.trim() || null;
        if (!url) {
          return {
            ok: false,
            error:
              "Restaurante sem url_page_twk cadastrada. NÃO gere link manualmente e NÃO peça para o cliente buscar pelo nome. Diga que está providenciando o link oficial e escale com PEDIDO_ESPECIAL para a equipe enviar a URL correta.",
          };
        }

        return {
          ok: true,
          data: {
            restaurant_id: r.restaurant_id,
            restaurant_name: r.name,
            city: r.city,
            country: r.country,
            booking_url: url,
          },
        };
      }
      case "get_restaurant_location": {
        // restaurant_id is preferred; restaurant_name + city work as fallback
        // so a Maps link can ALWAYS be produced — even without a clean DB row.
        const r = input.restaurant_id
          ? await getRestaurantWithLocation(String(input.restaurant_id))
          : null;

        const name =
          (r?.name as string | null) ?? (input.restaurant_name as string | undefined) ?? null;
        const city =
          (r?.city as string | null) ?? (input.city as string | undefined) ?? null;
        const country =
          (r?.country as string | null) ?? (input.country as string | undefined) ?? null;

        if (!name && !city) {
          return {
            ok: false,
            error:
              "Informe ao menos o nome do restaurante ou a cidade. Peça esse dado ao cliente e chame a tool de novo — nunca diga que não tem o endereço.",
          };
        }

        let address = (r?.address as string | null) ?? null;
        let lat = (r?.latitude as number | null) ?? null;
        let lng = (r?.longitude as number | null) ?? null;

        // Missing address or coords → look it up on the internet (Google).
        if (!address || lat == null || lng == null) {
          const query = [name, city, country].filter(Boolean).join(", ");
          const resolved = await lookupAddress(query);
          if (resolved) {
            address = address ?? resolved.formattedAddress;
            lat = lat ?? resolved.lat;
            lng = lng ?? resolved.lng;
          }
        }

        // Maps link is ALWAYS produced: coords if available, else a name+city
        // search query (which always opens the place in Google Maps).
        const queryFallback = [name, city, country].filter(Boolean).join(", ");
        const maps_link = buildMapsLink({
          name: name ?? undefined,
          address: address ?? queryFallback,
          lat: lat ?? undefined,
          lng: lng ?? undefined,
        });

        return {
          ok: true,
          data: {
            restaurant_id: r?.restaurant_id ?? input.restaurant_id ?? null,
            name,
            address: address ?? queryFallback,
            address_is_precise: Boolean(address),
            city,
            country,
            latitude: lat,
            longitude: lng,
            telephone: r?.telephone_of_the_establishment ?? null,
            site_url: r?.site_url ?? null,
            maps_link,
          },
        };
      }
      case "compute_route_to_restaurant": {
        const r = await getRestaurantWithLocation(String(input.restaurant_id));
        if (!r) return { ok: false, error: "Restaurante não encontrado." };

        const addressStr =
          (r.address as string | null) ??
          [r.name, r.city, r.country].filter(Boolean).join(", ");

        let destLat = r.latitude as number | null;
        let destLng = r.longitude as number | null;
        if ((destLat == null || destLng == null) && addressStr) {
          const geo = await geocodeAddress(addressStr);
          if (geo) {
            destLat = geo.lat;
            destLng = geo.lng;
          }
        }
        if (destLat == null || destLng == null) {
          return { ok: false, error: "Não foi possível resolver as coordenadas do restaurante." };
        }

        const route = await computeRoute({
          origin: {
            lat: Number(input.client_latitude),
            lng: Number(input.client_longitude),
          },
          destination: { lat: destLat, lng: destLng },
          mode: (input.mode as TravelMode | undefined) ?? "driving",
        });
        if (!route) return { ok: false, error: "Não foi possível calcular a rota." };

        // "Saia agora": se o cliente informou o horário de chegada/reserva,
        // calcula a que horas sair (chegada − viagem − margem de segurança).
        const arrival = typeof input.arrival_time === "string" ? input.arrival_time : null;
        const bufferMin = Number(input.buffer_minutes ?? 10);
        const departure = arrival ? computeDeparture(arrival, route.duration_seconds, bufferMin) : null;

        return {
          ok: true,
          data: {
            ...route,
            restaurant_name: r.name,
            ...(departure
              ? {
                  arrive_by: arrival,
                  suggested_departure: departure.suggested_departure,
                  buffer_minutes: bufferMin,
                  note_overnight: departure.crossedMidnight,
                }
              : {}),
            maps_link: buildMapsLink({
              name: r.name as string | undefined,
              address: addressStr,
              lat: destLat,
              lng: destLng,
            }),
          },
        };
      }
      case "run_sql_read": {
        const rows = await runReadOnlyQuery(String(input.sql ?? ""));
        return { ok: true, data: rows };
      }
      case "find_user": {
        // Só a identidade confiável do canal — nunca email/telefone do modelo.
        if (!trustedEmail && !trustedPhone) {
          return identityRefusal(
            "Consulta de cadastro exige a identidade confiável do canal (telefone do WhatsApp ou remetente do e-mail).",
          );
        }
        const rows = await findUser({
          email: trustedEmail ?? undefined,
          phone: trustedPhone ?? undefined,
        });
        return { ok: true, data: rows };
      }
      case "registrar_compromisso": {
        const chat = contactKey(identity);
        if (!chat || !identity) return { ok: false, error: "Identidade do cliente indisponível." };
        const v = validarDataCompromisso(String(input.data ?? ""), new Date());
        if (!v.ok) return { ok: false, error: `Data recusada: ${v.motivo}.` };
        const id = await registrarCompromisso({
          chatId: chat,
          channel: identity.channel,
          due: v.due,
          oQue: String(input.o_que ?? "").replace(/\s+/g, " ").trim().slice(0, 300),
          reservationCode: typeof input.reservation_code === "string" ? input.reservation_code.trim().slice(0, 64) : null,
        });
        return { ok: true, data: { id, data_retorno: v.due, regra: "Cite esta data ao cliente na carta. A Aria voltará a ele nesse dia automaticamente." } };
      }
      case "set_outbound_consent": {
        if (!profileKey) return { ok: false, error: "Identidade do cliente indisponível." };
        await setOutboundConsent(profileKey, Boolean(input.opt_out), "agent");
        return { ok: true, data: { opted_out: Boolean(input.opt_out) } };
      }
      case "save_experience_review": {
        const saved = await saveExperienceReview({
          customerPhone: profileKey ?? String(input.customer_phone ?? ""),
          reservationCode: (input.reservation_code as string | undefined) ?? null,
          restaurantId: (input.restaurant_id as string | undefined) ?? null,
          platformRating: (input.platform_rating as number | undefined) ?? null,
          establishmentRating: (input.establishment_rating as number | undefined) ?? null,
          establishmentTags: input.establishment_tags as string[] | undefined,
          platformTags: input.platform_tags as string[] | undefined,
          feedback: (input.feedback as string | undefined) ?? null,
          language: (input.language as string | undefined) ?? null,
        });
        publish({
          kind: "tool_call",
          chat: profileKey,
          tool: "experience_review_saved",
          success: true,
          latency_ms: 0,
          at: new Date().toISOString(),
        });
        return { ok: true, data: saved };
      }
      // ─── Mensagens ricas (enviadas na hora pelo servidor) ──────────────────
      case "send_restaurant_options": {
        if (!waTo) {
          return {
            ok: false,
            error:
              "Mensagens ricas não estão disponíveis neste canal — entregue o conteúdo em texto normal.",
          };
        }
        const ids = Array.isArray(input.restaurant_ids)
          ? (input.restaurant_ids as unknown[]).map(String)
          : [];
        const rows = await getRestaurantsByIds(ids);
        if (rows.length === 0) {
          return { ok: false, error: "Nenhum restaurante válido para os IDs informados. Use IDs vindos das tools de busca." };
        }
        const body = sanitizeReply(String(input.body ?? ""));
        const recusa = recusaSeNotaInterna(body);
        if (recusa) return recusa;
        const sent = await sendInteractiveList(waTo, {
          body: body || "Aqui estão as opções da nossa curadoria:",
          buttonLabel: String(input.button_label ?? "Ver opções"),
          sectionTitle: (input.section_title as string | undefined) ?? "Nossa curadoria",
          rows: rows.map((r) => ({
            id: `restaurant:${r.restaurant_id}`,
            title: String(r.name ?? ""),
            description: [r.city, r.country].filter(Boolean).join(", "),
          })),
        });
        if (!sent) return { ok: false, error: "Falha ao enviar a lista. Apresente as opções em texto normal." };
        void logMessage({
          chatId: waTo, pushName: null, direction: "outbound",
          content: `[lista interativa] ${body} — ${rows.map((r) => r.name).join(" | ")}`,
        });
        return { ok: true, data: { sent: true, options: rows.map((r) => ({ restaurant_id: r.restaurant_id, name: r.name })) } };
      }
      case "send_quick_replies": {
        if (!waTo) {
          return {
            ok: false,
            error:
              "Mensagens ricas não estão disponíveis neste canal — entregue o conteúdo em texto normal.",
          };
        }
        const options = Array.isArray(input.options) ? (input.options as Array<{ id?: string; label?: string }>) : [];
        const buttons = options
          .filter((o) => o?.label)
          .slice(0, 3)
          .map((o) => ({ id: String(o.id ?? o.label), title: sanitizeReply(String(o.label)) }));
        if (buttons.length === 0) return { ok: false, error: "Informe ao menos um botão com label." };
        const body = sanitizeReply(String(input.body ?? ""));
        if (!body) return { ok: false, error: "Informe o texto (body) da mensagem." };
        const recusaBotoes = recusaSeNotaInterna(body);
        if (recusaBotoes) return recusaBotoes;
        const sent = await sendInteractiveButtons(waTo, body, buttons);
        if (!sent) return { ok: false, error: "Falha ao enviar os botões. Faça a pergunta em texto normal." };
        void logMessage({
          chatId: waTo, pushName: null, direction: "outbound",
          content: `[botões] ${body} — ${buttons.map((b) => b.title).join(" | ")}`,
        });
        return { ok: true, data: { sent: true } };
      }
      case "send_booking_button": {
        if (!waTo) {
          return {
            ok: false,
            error:
              "Mensagens ricas não estão disponíveis neste canal — entregue o conteúdo em texto normal.",
          };
        }
        const r = await getRestaurantWithLocation(String(input.restaurant_id));
        if (!r) return { ok: false, error: "Restaurante não encontrado." };
        const url = (r.url_page_twk as string | null)?.trim() || null;
        if (!url) {
          return {
            ok: false,
            error:
              "Restaurante sem url_page_twk cadastrada. NÃO gere link manualmente. Diga com honestidade que a página de reserva dele ainda não está ativa, ofereça alternativas equivalentes e registre com log_attendance_event. Nunca prometa link futuro.",
          };
        }
        const body = sanitizeReply(String(input.body ?? "")) || `Sua reserva no *${r.name}* é feita direto na página oficial — escolha data, horário e número de pessoas.`;
        const recusaCta = recusaSeNotaInterna(body);
        if (recusaCta) return recusaCta;
        const sent = await sendCtaUrl(waTo, {
          body,
          displayText: "Reservar",
          url,
          footer: "The World Keys",
        });
        if (!sent) return { ok: false, error: "Falha ao enviar o botão. Entregue a URL exata em texto, sozinha na linha." };
        void logMessage({
          chatId: waTo, pushName: null, direction: "outbound",
          content: `[botão Reservar → ${url}] ${body}`,
        });
        return { ok: true, data: { sent: true, restaurant_name: r.name, booking_url: url } };
      }
      case "send_location_pin": {
        if (!waTo) {
          return {
            ok: false,
            error:
              "Mensagens ricas não estão disponíveis neste canal — entregue o conteúdo em texto normal.",
          };
        }
        const r = await getRestaurantWithLocation(String(input.restaurant_id));
        if (!r) return { ok: false, error: "Restaurante não encontrado." };
        let lat = r.latitude as number | null;
        let lng = r.longitude as number | null;
        const addressStr =
          (r.address as string | null) ?? [r.name, r.city, r.country].filter(Boolean).join(", ");
        if (lat == null || lng == null) {
          const geo = await geocodeAddress(addressStr);
          if (geo) { lat = geo.lat; lng = geo.lng; }
        }
        if (lat == null || lng == null) {
          return { ok: false, error: "Sem coordenadas para este restaurante. Use get_restaurant_location e entregue o maps_link em texto." };
        }
        const sent = await sendLocation(waTo, {
          latitude: Number(lat),
          longitude: Number(lng),
          name: (r.name as string | undefined) ?? undefined,
          address: (r.address as string | undefined) ?? undefined,
        });
        if (!sent) return { ok: false, error: "Falha ao enviar o pin. Entregue o maps_link em texto." };
        void logMessage({
          chatId: waTo, pushName: null, direction: "outbound",
          content: `[pin de localização] ${r.name ?? ""} — ${addressStr}`,
        });
        return { ok: true, data: { sent: true, name: r.name, latitude: lat, longitude: lng } };
      }
      case "log_attendance_event": {
        const res = await logAttendanceEvent({
          description: String(input.description),
          restaurantId: (input.restaurant_id as string | undefined) ?? null,
          reservationId: (input.reservation_id as string | undefined) ?? null,
        });
        return { ok: true, data: res };
      }
      case "send_reservation_details_to_venue": {
        // v28 (ADR-022 §2/§3): só a casa da reserva recebe a ficha; o telefone só quando ela exigiu (include_phone).
        const code = String(input.reservation_code ?? "").trim().toUpperCase();
        const idioma = (["pt", "en", "es", "fr", "it", "de"].includes(String(input.language)) ? String(input.language) : "en") as BaseLang;
        const reason = String(input.reason ?? "");
        if (reason.length < 8) return { ok: false, error: "reason obrigatório: cite o trecho da mensagem da casa." };
        if (!code) return { ok: false, error: "reservation_code obrigatório." };
        const c = await clienteDaReserva(code);
        if (!c) return { ok: false, error: `reserva ${code} não encontrada; peça à casa o código que aparece na notificação.` };
        let casaConfere = false;
        if (identity?.channel === "email" && trustedEmail) {
          const info = c.restaurant_id ? await getRestaurantInfo(c.restaurant_id) : [];
          const catalogEmail = (info[0] as { email_for_reservations?: string } | undefined)?.email_for_reservations ?? null;
          casaConfere = emailDomainMatches(trustedEmail, catalogEmail);
        } else if (identity?.channel === "whatsapp" && trustedPhone) {
          const casa = await identificarEstabelecimento(trustedPhone);
          casaConfere = !!casa && [casa, ...(casa.outras ?? [])].some((x) => x.restaurantId === String(c.restaurant_id));
        }
        if (!casaConfere) {
          return identityRefusal("Quem escreve não é a casa desta reserva (e-mail do catálogo ou número ligado à casa) — a ficha não sai. Oriente a casa a responder pelo link do pedido (theworldkeys.com/r/<código>).");
        }
        const incluirTelefone = input.include_phone === true;
        const ficha = fichaReservaParaCasa(idioma, {
          codigo: c.reservation_code,
          cliente: String(c.customer_name ?? "").trim() || "—",
          data: c.booking_date,
          hora: (c.reservation_time ?? "").slice(0, 5),
          pessoas: Number(c.people ?? 0),
          telefone: incluirTelefone ? (c.customer_phone ?? null) : null,
          pedido: c.booking_details ?? null,
          restaurante: c.restaurant_name ?? null,
        });
        if (trustedEmail) {
          await marcarPrefCasa(trustedEmail, incluirTelefone ? "exige_telefone" : "sem_link", c.restaurant_id ?? null).catch(() => {});
        }
        await registrarSaida({ origem: "atendimento", desfecho: "ficha_montada", evento: incluirTelefone ? "ficha_casa:com_telefone" : "ficha_casa:sem_link", reservationCode: c.reservation_code, motivo: (incluirTelefone ? "casa_exige_telefone: " : "casa_sem_link: ") + reason.slice(0, 160), locale: idioma }).catch(() => {});
        await logAttendanceEvent({
          description: `FICHA DA RESERVA À CASA [${incluirTelefone ? "com telefone" : "sem link"}] ${c.reservation_code} · ${c.restaurant_name ?? c.restaurant_id} · motivo: ${reason.slice(0, 160)}`,
          restaurantId: c.restaurant_id ?? null,
          reservationId: null,
        }).catch(() => {});
        return { ok: true, data: { ficha, telefone_incluido: incluirTelefone && !!c.customer_phone, instrucao: "Cole a ficha inteira na resposta à casa, sem alterar os dados, e feche com o convite à conta gratuita em uma linha." } };
      }
      case "manage_reservation": {
        // Só o restaurante da reserva decide por ela (ADR-014): e-mail da casa do catálogo ou, desde a v28, número ligado à casa.
        if (!(identity?.channel === "email" && trustedEmail) && !(identity?.channel === "whatsapp" && trustedPhone)) {
          return identityRefusal("manage_reservation só vale para a resposta do restaurante (e-mail da casa ou WhatsApp ligado à casa).");
        }
        const code = String(input.reservation_code ?? "").trim().toUpperCase();
        const action = String(input.action ?? "");
        const newTime = input.new_time ? String(input.new_time) : undefined;
        const reason = String(input.reason ?? "");
        if (reason.length < 8) return { ok: false, error: "reason obrigatório: cite o trecho da mensagem da casa." };
        let reserva;
        try {
          reserva = await fetchReservation(code);
        } catch (e) {
          return { ok: false, error: `não consegui ler a reserva ${code} na plataforma: ${e instanceof Error ? e.message : e}` };
        }
        const rid = String(reserva.restaurant?.restaurant_id ?? "");
        let casaConfere = false;
        if (identity?.channel === "email" && trustedEmail) {
          const info = rid ? await getRestaurantInfo(rid) : [];
          const catalogEmail = (info[0] as { email_for_reservations?: string } | undefined)?.email_for_reservations ?? reserva.restaurant?.email_for_reservations ?? null;
          casaConfere = emailDomainMatches(trustedEmail, catalogEmail);
        } else if (trustedPhone) {
          const casa = await identificarEstabelecimento(trustedPhone);
          casaConfere = !!casa && [casa, ...(casa.outras ?? [])].some((x) => x.restaurantId === rid);
        }
        if (!casaConfere) {
          return identityRefusal(
            "Quem escreve não é a casa desta reserva (e-mail de reservas do catálogo, ou número ligado à casa) — não posso aplicar a decisão. Oriente o restaurante a responder pelo link do pedido (theworldkeys.com/r/<código>).",
          );
        }
        const canal = identity?.channel === "email" ? "E-MAIL" : "WHATSAPP";
        const out = await manageReservation({ code, action: action as "accept" | "decline" | "reschedule", newTime });
        await logAttendanceEvent({
          description: `RESTAURANTE POR ${canal} [${action}${newTime ? " " + newTime : ""}] ${code} · ${reserva.restaurant?.name ?? rid} · motivo: ${reason.slice(0, 160)} · ${out.ok ? "ok status=" + out.status : "erro: " + out.error}`,
          restaurantId: rid || null,
          reservationId: null,
        }).catch(() => {});
        if (!out.ok) return out;
        // v28 (ADR-022 §4): na recusa, o cliente recebe o motivo da casa, pelo e-mail dele, além do aviso padrão da plataforma.
        let clienteMotivo: { enviado: boolean; motivo?: string } | null = null;
        if (action === "decline") clienteMotivo = await avisarClienteDaRecusa(code, limparMotivo(reason), reserva);
        return { ok: true, data: { applied: action, new_time: newTime ?? null, status_now: out.status, cliente_avisado_com_motivo: clienteMotivo, note: action === "reschedule" ? "O cliente recebeu e-mail com Aceitar/Recusar o novo horário; o status muda quando ele decidir." : action === "decline" ? (clienteMotivo?.enviado ? "Cliente avisado pela plataforma e, por e-mail, com o motivo da casa." : `Cliente avisado pela plataforma; a carta com o motivo não saiu (${clienteMotivo?.motivo ?? "?"}).`) : "Cliente avisado pela plataforma." } };
      }
      case "escalate_to_human": {
        const phone = trustedPhone ?? trustedEmail ?? String(input.customer_phone ?? "");
        // Fonte de verdade do painel: tabela própria aria_escalations.
        // Fail-closed: se este INSERT falhar, ninguém do time seria avisado —
        // devolve erro para o modelo comunicar o cliente e tentar de novo.
        // v28 (ADR-022): o servidor decide a classe. Só JURIDICO fica na fila humana; REMOCAO/CORRECAO viram caso do
        // MAESTRO; o resto é gravado como telemetria e o modelo recebe a instrução de resolver.
        let decisao;
        try {
          decisao = await logEscalation({
            tag: String(input.tag),
            summary: String(input.summary ?? ""),
            phone,
            reservationCode: (input.reservation_code as string | undefined) ?? null,
          });
        } catch (e) {
          console.error("[escalate] falha ao gravar aria_escalations", e);
          return {
            ok: false,
            error: "Falha ao registrar a escalação — nenhum atendente foi notificado. Tente novamente.",
          };
        }

        // Audit log legado (best-effort; pode falhar se o schema de update_events diferir).
        await logAttendanceEvent({
          description: `ESCALAÇÃO [${String(input.tag)}] ${String(input.summary)} | phone=${phone} code=${String(input.reservation_code ?? "n/a")}`,
          restaurantId: null,
          reservationId: null,
        }).catch((e) => console.error("[escalate] failed to log event", e));

        console.warn("[escalate]", {
          tag: input.tag,
          summary: input.summary,
          // Contato mascarado no log — só os últimos 4 dígitos.
          customer_phone: phone.length > 4 ? `***${phone.slice(-4)}` : phone,
          reservation_code: input.reservation_code,
        });

        if (decisao.classe === "telemetria") {
          return { ok: true, data: { escalated: false, registrado: "telemetria", tag: input.tag, instrucao: "ADR-022: isto não é caso humano e ninguém vai ler. Resolva AGORA pelas ferramentas (manage_reservation, send_reservation_details_to_venue, get_restaurant_booking_link, log_attendance_event) e responda ao destinatário com o próximo passo concreto, sem citar fila nem equipe." } };
        }
        if (decisao.classe === "agente") {
          return { ok: true, data: { escalated: false, registrado: "caso_do_maestro", tag: decisao.tag, instrucao: "Caso registrado para o MAESTRO executar (retenção e exclusão, ADR-018). Responda à casa reconhecendo o pedido, sem prazo e sem oferta." } };
        }
        return { ok: true, data: { escalated: true, tag: decisao.tag, motivo: decisao.motivo } };
      }
      default:
        return { ok: false, error: `Unknown tool: ${name}` };
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[tool:${name}]`, msg);
    return { ok: false, error: msg };
  }
}

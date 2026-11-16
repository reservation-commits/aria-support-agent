/**
 * alertaEquipe.ts — a Aria avisa alguém da equipe no WhatsApp, a pedido de outro agente (v27, 14/11/2026).
 *
 * Primeiro uso: o Olheiro do Instagram pede para avisar o Julien quando um pedido de reserva num post do
 * @wantedchauffeur fica 30 minutos sem resposta. A mensagem vai pelo MESMO template do alerta ao operador
 * (três campos: sistema, situação, horário), já aprovado na Meta: assim chega mesmo fora da janela de 24 h e
 * não depende de template novo.
 *
 * Quem pode receber é uma lista fechada no ambiente (TEAM_ALERT_WHATSAPP="julien=+33…,marlon=+33…"): quem chama
 * manda o NOME da pessoa, nunca o número. Um agente não consegue mandar mensagem para fora da equipe por aqui.
 * Não é mensagem a cliente: não consulta opt-in e não conta no teto diário. Tem teto próprio por pessoa e por
 * hora, e o mesmo `evento` não sai duas vezes em 24 h (quem chama pode repetir sem medo).
 *
 * O núcleo (validar, limitar) é puro e mora em alertaEquipeRegra.ts.
 */

import { BUILD } from "./buildInfo.js";
import { config } from "./config.js";
import { registrarMensagemEnviada } from "./deliveryStatus.js";
import { registrarSaida } from "./outboundLog.js";
import { avaliarTelefone } from "./phoneQuality.js";
import { sendTemplate } from "./whatsapp.js";
import { criarLimitador, horaAvisoEquipe, lerEquipe, type PedidoAlertaEquipe } from "./alertaEquipeRegra.js";

export type { PedidoAlertaEquipe };

export function alertaEquipeLigado(): boolean {
  return !!config.teamAlert.secret && Object.keys(lerEquipe(config.teamAlert.to)).length > 0 && !!(config.teamAlert.template || config.operatorAlert.template);
}

const limitador = criarLimitador(config.teamAlert.maxPerHour);

/** Envia. Devolve o desfecho para a rota responder a quem chamou. Nunca lança. */
export async function alertarEquipe(p: PedidoAlertaEquipe): Promise<{ ok: boolean; desfecho: string }> {
  const equipe = lerEquipe(config.teamAlert.to);
  const template = config.teamAlert.template || config.operatorAlert.template;
  const locale = config.teamAlert.locale || config.operatorAlert.locale;
  const evento = `alerta_equipe:${p.evento}`;
  const veredito = limitador.avaliar(p);
  if (veredito === "repetido") return { ok: true, desfecho: "ja_enviado" };
  if (veredito === "teto") {
    await registrarSaida({ origem: "alerta", evento, desfecho: "alerta_equipe_teto", template, locale, motivo: `teto de ${config.teamAlert.maxPerHour}/h para ${p.destinatario}`, traceId: BUILD });
    return { ok: false, desfecho: "teto_por_hora" };
  }
  const tel = avaliarTelefone(equipe[p.destinatario] ?? "");
  if (!tel.e164) return { ok: false, desfecho: "numero_invalido" };
  try {
    const envio = await sendTemplate({ to: tel.e164, template, locale, bodyParams: [p.sistema, p.situacao, horaAvisoEquipe(new Date())] });
    if (!envio.ok) {
      await registrarSaida({ origem: "alerta", evento, desfecho: "alerta_equipe_falhou", template, locale, motivo: `Cloud API recusou o template '${template}' (${locale})`, traceId: BUILD });
      return { ok: false, desfecho: "meta_recusou" };
    }
    limitador.registrar(p);
    await registrarSaida({ origem: "alerta", evento, desfecho: "alerta_equipe_enviado", template, locale, pais: tel.pais, motivo: `${p.destinatario}: ${p.situacao}`.slice(0, 300), traceId: BUILD });
    await registrarMensagemEnviada({ messageId: envio.messageId, reservationCode: null, template, locale, destinatario: "operador", evento });
    return { ok: true, desfecho: "enviado" };
  } catch (err) {
    console.error(`[alerta-equipe] falha: ${err instanceof Error ? err.message.slice(0, 120) : "erro"}`);
    return { ok: false, desfecho: "falha_envio" };
  }
}

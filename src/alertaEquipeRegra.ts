/**
 * alertaEquipeRegra.ts — o núcleo puro do alerta à equipe (v27): quem pode receber, o que é um pedido válido,
 * o teto por hora e a repetição. Sem config, sem rede: testado em test/alertaEquipe.test.ts.
 */

export type PedidoAlertaEquipe = { destinatario: string; sistema: string; situacao: string; evento: string };

/** "julien=+33…, marlon = +33…" → { julien: "+33…", marlon: "+33…" }. Nome em minúsculas, sem acento. */
export function lerEquipe(texto: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const parte of String(texto || "").split(/[,;\n]/)) {
    const m = parte.match(/^\s*([A-Za-zÀ-ÿ._-]{2,30})\s*=\s*(\+?[\d\s().-]{6,24})\s*$/);
    if (m) out[m[1].normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()] = m[2].replace(/[\s().-]/g, "");
  }
  return out;
}

/** Valida o corpo do pedido. Nunca aceita número: só o nome de alguém da lista. */
export function validarPedido(b: unknown, equipe: Record<string, string>): { ok: true; pedido: PedidoAlertaEquipe } | { ok: false; motivo: string } {
  const o = (b ?? {}) as Record<string, unknown>;
  const dest = typeof o.destinatario === "string" ? o.destinatario.trim().toLowerCase() : "";
  if (!dest || !(dest in equipe)) return { ok: false, motivo: `destinatario_desconhecido: use um de ${Object.keys(equipe).join(", ") || "(nenhum configurado)"}` };
  const limpar = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/[\r\n\t]+/g, " ").replace(/ {4,}/g, "   ").trim().slice(0, max) : "");
  const sistema = limpar(o.sistema, 60);
  const situacao = limpar(o.situacao, 300);
  const evento = limpar(o.evento, 120);
  if (!sistema || !situacao) return { ok: false, motivo: "payload_invalido: sistema e situacao são obrigatórios" };
  if (!evento) return { ok: false, motivo: "payload_invalido: evento (chave única do aviso) é obrigatório" };
  return { ok: true, pedido: { destinatario: dest, sistema, situacao, evento } };
}

/** Teto por pessoa e por hora, e o mesmo evento uma vez só em 24 h. Estado em memória do processo. */
export function criarLimitador(tetoPorHora: number) {
  const envios = new Map<string, number[]>();
  const eventos = new Map<string, number>();
  return {
    avaliar(p: PedidoAlertaEquipe, agora = Date.now()): "ok" | "repetido" | "teto" {
      for (const [k, t] of eventos) if (agora - t > 24 * 3_600_000) eventos.delete(k);
      if (eventos.has(`${p.destinatario}|${p.evento}`)) return "repetido";
      const lista = (envios.get(p.destinatario) ?? []).filter((t) => agora - t < 3_600_000);
      envios.set(p.destinatario, lista);
      if (lista.length >= tetoPorHora) return "teto";
      return "ok";
    },
    registrar(p: PedidoAlertaEquipe, agora = Date.now()): void {
      eventos.set(`${p.destinatario}|${p.evento}`, agora);
      envios.set(p.destinatario, [...(envios.get(p.destinatario) ?? []), agora]);
    },
  };
}

/** "14/11 7:31 PM (Paris)": a hora do aviso em AM/PM, decisão do fundador (05/11) para todo país e idioma. */
export function horaAvisoEquipe(d: Date): string {
  const p = new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Paris", day: "2-digit", month: "2-digit", hour: "numeric", minute: "2-digit", hour12: true }).formatToParts(d);
  const v = (t: string) => p.find((x) => x.type === t)?.value ?? "";
  return `${v("day")}/${v("month")} ${v("hour")}:${v("minute")} ${v("dayPeriod").toUpperCase()} (Paris)`;
}

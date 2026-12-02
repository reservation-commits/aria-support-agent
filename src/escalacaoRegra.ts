/**
 * escalacaoRegra.ts — o que é escalação e o que é telemetria (lógica pura, sem I/O).
 *
 * POR QUE EXISTE (v22, 2026-10-22, plano B4)
 * Em 21/10 a fila `aria_escalations` tinha 15 abertas e 14 eram do próprio sistema: o juiz avisando
 * que o juiz reprovou, a revisão avisando que reteve, o compromisso avisando que a janela fechou.
 * Nenhuma pedia uma ação que um humano pudesse executar — e a única que pedia (LOFOTEN, remoção)
 * ficou 16 dias sem leitura no meio do ruído. Regra: **escalação sem ação humana possível não é
 * escalação, é telemetria** — e telemetria mora em `aria_quality_scores` / `aria_scope_blocks`.
 *
 * v28 (ADR-022, 2026-12-02, decisão do Márlon): **a fila humana recebe só o jurídico.** Em 2/12 a fila
 * tinha casos de 23, 35 e 37 dias (White Rabbit exigindo o telefone do cliente e sem abrir links; respostas
 * retidas de outubro; Kitchen6 pedindo remoção) — todos com ação clara que a Aria sabe executar. Toda
 * escalação passa por `decidirEscalacao`, que devolve uma de três classes:
 *   - `humano`     → tag JURIDICO: advogado, processo, autoridade de dados, imprensa, marca. Fica aberta.
 *   - `agente`     → REMOCAO_LISTAGEM / CORRECAO_LISTAGEM: é a FILA DE CASOS do MAESTRO (a retenção do
 *                    ADR-018 lê daqui), não a fila humana. Nasce aberta com dono MAESTRO.
 *   - `telemetria` → tudo o mais: gravado já encerrado (resolved_by = adr-022), para auditoria, e o
 *                    agente resolve pelas ferramentas.
 */

/**
 * v28: as tags que uma pessoa precisa ler. JURIDICO é a decisão do Márlon; PAGAMENTO fica porque dinheiro e cartão
 * continuam humanos na constituição (ADR-019 §6) — só entra quando a Aria NÃO conseguiu entregar o aviso ao cliente.
 */
export const TAGS_HUMANAS = ["JURIDICO", "PAGAMENTO"] as const;
/** v28: casos que a frota executa (retenção e exclusão do MAESTRO), abertos com dono, fora da fila humana. */
export const TAGS_AGENTE = ["REMOCAO_LISTAGEM", "CORRECAO_LISTAGEM"] as const;

/** Tags antigas (v22): continuam aceitas na entrada, mas viram telemetria, salvo quando o texto é jurídico. */
export const TAGS_ACIONAVEIS = [
  "RESPONDER",
  "REMOCAO_LISTAGEM",
  "CORRECAO_LISTAGEM",
  "URGENTE",
  "PARCEIRO_B2B",
  "PEDIDO_ESPECIAL",
  "MODIFICACAO",
  "ATRASADO",
  "PENDENTE_12H",
] as const;
export type TagAcionavel = (typeof TAGS_ACIONAVEIS)[number];

/** Resumos que descrevem o funcionamento interno — nunca mais abrem escalação. */
export const PREFIXOS_TELEMETRIA = [
  "[juiz] ",                                   // notas reprovadas (ficam em aria_quality_scores)
  "[revisao] revisor semântico indisponível",  // degradação, não incidente de cliente (o monitor já vigia o modelo)
] as const;

export type ClasseEscalacao = "acionavel" | "telemetria";

export function classificarEscalacao(e: { tag: string; summary: string }): ClasseEscalacao {
  const s = (e.summary ?? "").trimStart();
  if (PREFIXOS_TELEMETRIA.some((p) => s.startsWith(p))) return "telemetria";
  if ((TAGS_ACIONAVEIS as readonly string[]).includes(e.tag)) return "acionavel";
  return /responder pelo painel|enviar manualmente|responder por humano/i.test(s) ? "acionavel" : "telemetria";
}

/** Dono padrão de uma escalação (ADR-016: atendimento é do MAESTRO; jurídico sobe ao fundador). */
export function donoPadrao(tag: string): string {
  return tag === "JURIDICO" || tag === "PAGAMENTO" || tag === "URGENTE" ? "fundador" : "MAESTRO";
}

export const PREFIXOS_VENCEM = ["[revisao] resposta ", "[compromisso] "] as const;
export const DIAS_VENCIMENTO = 7;

export function prefixoResponder(chatId: string): string {
  return `[responder] ${chatId.slice(0, 80)}`;
}

export function resumoResponder(chatId: string, canal: string, porque: string): string {
  return `${prefixoResponder(chatId)} — ${porque.slice(0, 220)}. Ação: responder a esta conversa pelo painel (canal ${canal}).`;
}

// ─── v28: jurídico ou risco jurídico (ADR-022) ────────────────────────────────

/**
 * Sinais de jurídico ou risco jurídico, nos seis idiomas da Aria. Lista fechada e visível: é o que
 * separa a fila humana do resto. Comparação em minúsculas, sem acentos.
 */
const SINAIS_JURIDICOS: Array<[RegExp, string]> = [
  [/\b(avocats?|lawyers?|attorneys?|advogad[oa]s?|abogad[oa]s?|avvocat[oi]|anw[aä]lt(?:in|e)?|rechtsanwalt|solicitor|legal counsel|juridique|legal department|departamento jur[ií]dico|service juridique|ufficio legale|rechtsabteilung)\b/, "advogado ou departamento jurídico"],
  [/\b(mise en demeure|lettre recommand[ée]e|formal notice|cease and desist|notificac[aã]o extrajudicial|burofax|diffida|abmahnung|einstweilige verf[uü]gung)\b/, "notificação formal"],
  [/\b(proc[eè]s|lawsuit|poursuites?|tribunal|court|judge|juge|juiz|processo judicial|a[cç][aã]o judicial|demanda judicial|denuncia|querela|klage|gericht|huissier|bailiff|sue (you|the company)|we will sue|poursuivre en justice|processar)\b/, "ameaça ou ação judicial"],
  [/\b(cnil|gdpr|rgpd|dsgvo|aepd|garante privacy|ico\b|dpo|data protection (officer|authority)|autorit[ée] de protection des donn[ée]es|autoridade de prote[cç][aã]o de dados|protection des donn[ée]es personnelles|violation de donn[ée]es|data breach|fuite de donn[ée]es|vazamento de dados|droit [àa] l.effacement|right to erasure|right to be forgotten)\b/, "proteção de dados / autoridade"],
  [/\b(journalist[ea]?s?|jornalista|presse|press\b|imprensa|m[ée]dias?|newspaper|journal|reporter|giornalista|zeitung|publicly expose|expor publicamente|d[ée]noncer publiquement)\b/, "imprensa"],
  [/\b(marque d[ée]pos[ée]e|trademark|trade mark|propri[ée]t[ée] intellectuelle|intellectual property|propriedade intelectual|marchio registrato|markenrecht|copyright|droits? d.auteur|direitos autorais|contrefa[cç]on|infringement|usurpation|usage ill[ée]gal|illegal use|uso ileg[ií]timo|unauthori[sz]ed use of our (name|brand|logo))\b/, "marca ou propriedade intelectual"],
  [/\b(plainte|complaint to the|queixa (formal|na)|denuncia alla|beschwerde bei|regulator|autorit[ée]s?|authorities|polic[ei]a?|gendarmerie)\b/, "queixa a autoridade"],
  [/\b(diffamation|defamation|difama[cç][aã]o|calomnie|libel|slander|diffamazione|verleumdung|fraud|fraude|escroquerie|truffa|betrug|arnaque|scam)\b/, "acusação grave (difamação, fraude)"],
];

const semAcento = (s: string): string =>
  String(s ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "");

/** Motivo jurídico encontrado no texto, ou null. Determinístico, sem modelo. */
export function motivoJuridico(texto: string): string | null {
  const n = semAcento(texto);
  for (const [re, motivo] of SINAIS_JURIDICOS) if (re.test(n)) return motivo;
  return null;
}

export type ClasseAdr022 = "humano" | "agente" | "telemetria";

export interface DecisaoEscalacao {
  classe: ClasseAdr022;
  /** Tag gravada: JURIDICO quando humano; a tag de caso quando agente; a tag original na telemetria. */
  tag: string;
  dono: string | null;
  /** Nota gravada em resolution_note quando a escalação nasce encerrada (telemetria). */
  nota: string | null;
  /** O motivo jurídico, quando foi ele que decidiu. */
  motivo: string | null;
}

/**
 * ADR-022: decide o destino de qualquer pedido de escalação. `texto` é a mensagem original (quando houver),
 * para o sinal jurídico ser lido na fonte e não só no resumo do modelo.
 */
export function decidirEscalacao(e: { tag: string; summary: string; texto?: string | null }): DecisaoEscalacao {
  const tag = String(e.tag ?? "").trim().toUpperCase();
  const motivo = motivoJuridico(`${e.summary ?? ""}\n${e.texto ?? ""}`);
  if (tag === "JURIDICO" || motivo) {
    return { classe: "humano", tag: "JURIDICO", dono: donoPadrao("JURIDICO"), nota: null, motivo: motivo ?? "tag JURIDICO pedida pelo agente" };
  }
  if (tag === "PAGAMENTO") {
    return { classe: "humano", tag: "PAGAMENTO", dono: "fundador", nota: null, motivo: "cartão ou pagamento exigido por terceiro e a Aria não conseguiu avisar o cliente" };
  }
  if ((TAGS_AGENTE as readonly string[]).includes(tag)) {
    return { classe: "agente", tag, dono: "MAESTRO", nota: null, motivo: null };
  }
  return {
    classe: "telemetria",
    tag: tag || "ALTA",
    dono: null,
    nota: `telemetria (ADR-022, 2/12/2026): não é caso humano — a Aria resolve pelas ferramentas; registro para auditoria`,
    motivo: null,
  };
}

/** Nota padrão do encerramento em lote da fila anterior ao ADR-022. */
export const NOTA_ENCERRAMENTO_ADR022 =
  "encerrada em lote por decisão de 2/12/2026 (ADR-022): caso resolvível pelos agentes; reaberta só se o contato voltar";

// ─── v28: sinais do estabelecimento que mudam a resposta (ADR-022 §2 e §3) ───

/** A casa diz que só aceita a reserva com o telefone (ou contato) do cliente. */
export function casaExigeTelefone(texto: string): boolean {
  const n = semAcento(texto);
  return /\b(num[eé]ro|number|telefone|tel[eé]fono|telefono|telephone|phone|contact(?: number| details| du client| of the (?:guest|client|customer))?|mobile|portable|cellulare|handynummer|whatsapp)\b/.test(n)
    && /\b(client|guest|customer|cliente|ospite|gast|kunde)\b/.test(n)
    && /\b(need|require|necessit|besoin|exig|obligat|mandatory|only|seulement|sans|without|sem o?|senza|ohne|cannot|can't|unable|impossible|n[aã]o (?:conseguimos|podemos)|ne (?:pouvons|peut)|non possiamo|k[oö]nnen (?:wir )?nicht|please (?:send|provide|share)|merci de (?:nous )?(?:communiquer|envoyer|transmettre)|envie|share|provide|communiquer|transmettre)\b/.test(n);
}

/** A casa diz que não pode abrir links externos (política de segurança, firewall, TI). */
export function casaSemLink(texto: string): boolean {
  const n = semAcento(texto);
  return /\b(links?|liens?|hyperlinks?|url|enlaces?|collegamenti|verkn[uü]pfung|bot[aã]o|button|bouton|bottone)\b/.test(n)
    && /\b(security polic|politica de seguranca|politique de securite|politica di sicurezza|sicherheitsrichtlinie|firewall|blocked|bloqueado|bloque|bloccat|gesperrt|not allowed|interdit|prohibid|vietat|verboten|cannot (?:open|click|access|use)|can't (?:open|click|access)|unable to (?:open|click|access)|nao (?:conseguimos|podemos) (?:abrir|acessar|clicar)|ne (?:pouvons|peut) pas (?:ouvrir|cliquer|acceder)|non possiamo (?:aprire|cliccare)|k[oö]nnen (?:wir )?(?:keine|nicht) (?:links )?[oö]ffnen|external links?|liens? externes?|enlaces externos|link esterni|externe links|do not (?:open|click)|we don't open|n'ouvrons pas)\b/.test(n);
}

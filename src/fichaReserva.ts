/**
 * fichaReserva.ts — textos fixos do ADR-022 (2026-12-02), nos seis idiomas da Aria. Lógica pura.
 *
 *  1. `fichaReservaParaCasa`: os dados da reserva no corpo da mensagem, para a casa que não abre links
 *     ou que exige o telefone do cliente (§2 e §3). Pede a resposta por reply, com uma pergunta só.
 *  2. `cartaRecusaAoCliente`: a casa não pôde confirmar — o cliente recebe o motivo dado pela casa, em uma
 *     frase, e o caminho para outra mesa (§4). Sem prazo, sem promessa.
 *  3. `cartaCartaoExigidoAoCliente`: o sistema de reservas da casa exige garantia por cartão — o cliente
 *     conclui no sistema da casa, pelo link que ela mandou; nenhum valor passa pela TWK (§6).
 *
 * Toda carta passa pela porta de saída (outboundGate) antes de sair: texto fixo, trava em código.
 * Hora sempre em AM/PM (decisão do fundador, 05/11/2026).
 */
import type { BaseLang } from "./locale.js";

export interface DadosFicha {
  codigo: string;
  cliente: string;
  data: string; // YYYY-MM-DD
  hora: string; // HH:MM (24 h, como vem da plataforma)
  pessoas: number;
  telefone?: string | null;
  pedido?: string | null;
  restaurante?: string | null;
}

const MESES: Record<BaseLang, string[]> = {
  pt: ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"],
  en: ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"],
  es: ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"],
  fr: ["janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août", "septembre", "octobre", "novembre", "décembre"],
  it: ["gennaio", "febbraio", "marzo", "aprile", "maggio", "giugno", "luglio", "agosto", "settembre", "ottobre", "novembre", "dicembre"],
  de: ["Januar", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September", "Oktober", "November", "Dezember"],
};

/** "2026-12-05" → "5 de dezembro de 2026" / "December 5, 2026" / "5 décembre 2026". Data inválida sai como veio. */
export function dataPorExtenso(iso: string, idioma: BaseLang): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso ?? ""));
  if (!m) return String(iso ?? "");
  const [, a, mes, dia] = m;
  const d = Number(dia);
  const nome = MESES[idioma][Number(mes) - 1] ?? mes;
  switch (idioma) {
    case "pt": return `${d} de ${nome} de ${a}`;
    case "es": return `${d} de ${nome} de ${a}`;
    case "en": return `${nome} ${d}, ${a}`;
    case "de": return `${d}. ${nome} ${a}`;
    default: return `${d} ${nome} ${a}`;
  }
}

/** "19:30" → "7:30 PM". Hora inválida sai como veio. */
export function horaAmPm(hhmm: string): string {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(hhmm ?? ""));
  if (!m) return String(hhmm ?? "");
  const h = Number(m[1]);
  const suf = h < 12 ? "AM" : "PM";
  return `${h % 12 || 12}:${m[2]} ${suf}`;
}

type Rotulos = { saudacao: string; titulo: string; codigo: string; cliente: string; data: string; hora: string; pessoas: string; telefone: string; pedido: string; pergunta: string; fecho: string; ass: string };

const R: Record<BaseLang, Rotulos> = {
  pt: { saudacao: "Olá,", titulo: "Pedido de reserva", codigo: "Código", cliente: "Cliente", data: "Data", hora: "Hora", pessoas: "Pessoas", telefone: "Telefone do cliente", pedido: "Pedido especial", pergunta: "Vocês confirmam esta mesa? Basta responder a este e-mail com SIM ou NÃO (e, se não, o motivo em uma linha). O cliente recebe a resposta automaticamente.", fecho: "Obrigada", ass: "Aria, The World Keys" },
  en: { saudacao: "Hello,", titulo: "Reservation request", codigo: "Code", cliente: "Guest", data: "Date", hora: "Time", pessoas: "Guests", telefone: "Guest's phone", pedido: "Special request", pergunta: "Can you confirm this table? Just reply to this e-mail with YES or NO (and, if no, the reason in one line). The guest is informed automatically.", fecho: "Thank you", ass: "Aria, The World Keys" },
  es: { saudacao: "Hola,", titulo: "Solicitud de reserva", codigo: "Código", cliente: "Cliente", data: "Fecha", hora: "Hora", pessoas: "Personas", telefone: "Teléfono del cliente", pedido: "Petición especial", pergunta: "¿Confirman esta mesa? Basta con responder a este correo con SÍ o NO (y, si no, el motivo en una línea). El cliente recibe la respuesta automáticamente.", fecho: "Gracias", ass: "Aria, The World Keys" },
  fr: { saudacao: "Bonjour,", titulo: "Demande de réservation", codigo: "Code", cliente: "Client", data: "Date", hora: "Heure", pessoas: "Personnes", telefone: "Téléphone du client", pedido: "Demande particulière", pergunta: "Confirmez-vous cette table ? Il suffit de répondre à cet e-mail par OUI ou NON (et, si non, la raison en une ligne). Le client est informé automatiquement.", fecho: "Merci", ass: "Aria, The World Keys" },
  it: { saudacao: "Buongiorno,", titulo: "Richiesta di prenotazione", codigo: "Codice", cliente: "Cliente", data: "Data", hora: "Ora", pessoas: "Persone", telefone: "Telefono del cliente", pedido: "Richiesta particolare", pergunta: "Confermate questo tavolo? Basta rispondere a questa e-mail con SÌ o NO (e, se no, il motivo in una riga). Il cliente riceve la risposta automaticamente.", fecho: "Grazie", ass: "Aria, The World Keys" },
  de: { saudacao: "Guten Tag,", titulo: "Reservierungsanfrage", codigo: "Code", cliente: "Gast", data: "Datum", hora: "Uhrzeit", pessoas: "Personen", telefone: "Telefon des Gastes", pedido: "Besonderer Wunsch", pergunta: "Können Sie diesen Tisch bestätigen? Antworten Sie einfach auf diese E-Mail mit JA oder NEIN (und bei Nein mit dem Grund in einer Zeile). Der Gast wird automatisch informiert.", fecho: "Vielen Dank", ass: "Aria, The World Keys" },
};

/** A ficha da reserva no corpo da mensagem à casa. Com `telefone`, a linha do telefone entra; sem, não. */
export function fichaReservaParaCasa(idioma: BaseLang, d: DadosFicha): string {
  const r = R[idioma] ?? R.en;
  const linhas = [
    r.saudacao,
    "",
    `${r.titulo}${d.restaurante ? ` — ${d.restaurante}` : ""}`,
    `${r.codigo}: ${d.codigo}`,
    `${r.cliente}: ${d.cliente}`,
    `${r.data}: ${dataPorExtenso(d.data, idioma)}`,
    `${r.hora}: ${horaAmPm(d.hora)}`,
    `${r.pessoas}: ${d.pessoas}`,
  ];
  if (d.telefone) linhas.push(`${r.telefone}: ${d.telefone}`);
  if (d.pedido && d.pedido.trim()) linhas.push(`${r.pedido}: ${d.pedido.trim()}`);
  return `${linhas.join("\n")}\n\n${r.pergunta}\n\n${r.fecho},\n${r.ass}`;
}

export interface DadosRecusa {
  nome: string; // primeiro nome do cliente
  restaurante: string;
  data: string; // YYYY-MM-DD
  hora: string; // HH:MM
  motivo: string; // o motivo dado pela casa, em uma frase (já no idioma do cliente ou literal)
  linkAlternativas?: string | null; // página do cliente ou de busca, quando houver
}

const REC: Record<BaseLang, (d: DadosRecusa, data: string, hora: string) => { assunto: string; corpo: string }> = {
  pt: (d, data, hora) => ({
    assunto: `Sua reserva no ${d.restaurante} — ${data}`,
    corpo: `Olá, ${d.nome}.\n\nO ${d.restaurante} não pôde confirmar a mesa de ${data} às ${hora}. O motivo que a casa nos deu: ${d.motivo}\n\nSe quiser, responda a este e-mail com a data e o número de pessoas e eu proponho outras casas do mesmo nível para a mesma noite.${d.linkAlternativas ? `\n\nVocê também pode escolher outra casa aqui: ${d.linkAlternativas}` : ""}\n\nAria\nThe World Keys`,
  }),
  en: (d, data, hora) => ({
    assunto: `Your reservation at ${d.restaurante} — ${data}`,
    corpo: `Hello ${d.nome},\n\n${d.restaurante} could not confirm the table on ${data} at ${hora}. The reason the restaurant gave us: ${d.motivo}\n\nIf you wish, reply to this e-mail with the date and number of guests and I will suggest other restaurants of the same level for the same evening.${d.linkAlternativas ? `\n\nYou can also choose another restaurant here: ${d.linkAlternativas}` : ""}\n\nAria\nThe World Keys`,
  }),
  es: (d, data, hora) => ({
    assunto: `Su reserva en ${d.restaurante} — ${data}`,
    corpo: `Hola, ${d.nome}.\n\n${d.restaurante} no pudo confirmar la mesa del ${data} a las ${hora}. El motivo que nos dio el restaurante: ${d.motivo}\n\nSi lo desea, responda a este correo con la fecha y el número de personas y le propongo otros restaurantes del mismo nivel para la misma noche.${d.linkAlternativas ? `\n\nTambién puede elegir otro restaurante aquí: ${d.linkAlternativas}` : ""}\n\nAria\nThe World Keys`,
  }),
  fr: (d, data, hora) => ({
    assunto: `Votre réservation chez ${d.restaurante} — ${data}`,
    corpo: `Bonjour ${d.nome},\n\n${d.restaurante} n'a pas pu confirmer la table du ${data} à ${hora}. La raison donnée par l'établissement : ${d.motivo}\n\nSi vous le souhaitez, répondez à cet e-mail avec la date et le nombre de personnes et je vous propose d'autres maisons du même niveau pour la même soirée.${d.linkAlternativas ? `\n\nVous pouvez aussi choisir une autre maison ici : ${d.linkAlternativas}` : ""}\n\nAria\nThe World Keys`,
  }),
  it: (d, data, hora) => ({
    assunto: `La sua prenotazione da ${d.restaurante} — ${data}`,
    corpo: `Buongiorno ${d.nome},\n\n${d.restaurante} non ha potuto confermare il tavolo del ${data} alle ${hora}. Il motivo indicato dal ristorante: ${d.motivo}\n\nSe lo desidera, risponda a questa e-mail con la data e il numero di persone e le propongo altri ristoranti dello stesso livello per la stessa sera.${d.linkAlternativas ? `\n\nPuò anche scegliere un altro ristorante qui: ${d.linkAlternativas}` : ""}\n\nAria\nThe World Keys`,
  }),
  de: (d, data, hora) => ({
    assunto: `Ihre Reservierung im ${d.restaurante} — ${data}`,
    corpo: `Guten Tag ${d.nome},\n\n${d.restaurante} konnte den Tisch am ${data} um ${hora} nicht bestätigen. Der vom Restaurant genannte Grund: ${d.motivo}\n\nWenn Sie möchten, antworten Sie auf diese E-Mail mit Datum und Personenzahl, und ich schlage Ihnen andere Restaurants desselben Niveaus für denselben Abend vor.${d.linkAlternativas ? `\n\nSie können hier auch ein anderes Restaurant wählen: ${d.linkAlternativas}` : ""}\n\nAria\nThe World Keys`,
  }),
};

/** A casa recusou: o cliente recebe o motivo e o caminho. Sem prazo, sem promessa de mesa. */
export function cartaRecusaAoCliente(idioma: BaseLang, d: DadosRecusa): { assunto: string; corpo: string } {
  const f = REC[idioma] ?? REC.en;
  return f({ ...d, motivo: limparMotivo(d.motivo) }, dataPorExtenso(d.data, idioma), horaAmPm(d.hora));
}

/** O motivo da casa em uma frase: sem quebras, sem e-mail, sem telefone, até 200 caracteres, ponto final. */
export function limparMotivo(motivo: string): string {
  let m = String(motivo ?? "").replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, "").replace(/\+?\d[\d .()-]{7,}\d/g, "").replace(/\s+/g, " ").trim();
  if (m.length > 200) m = `${m.slice(0, 197).trimEnd()}…`;
  if (!m) m = "—";
  if (!/[.!?…]$/.test(m)) m += ".";
  return m;
}

export interface DadosCartao {
  nome: string;
  restaurante: string;
  data: string;
  hora: string;
  sistema: string; // SevenRooms, TheFork…
  link: string | null; // o link que o sistema da casa mandou
  prazo: string | null; // o prazo que o sistema da casa deu, literal
}

const CARTAO: Record<BaseLang, (d: DadosCartao, data: string, hora: string) => { assunto: string; corpo: string }> = {
  pt: (d, data, hora) => ({
    assunto: `${d.restaurante} pede uma garantia por cartão — ${data}`,
    corpo: `Olá, ${d.nome}.\n\nO ${d.restaurante} usa o sistema ${d.sistema} e pede uma garantia por cartão para manter a mesa de ${data} às ${hora}.${d.prazo ? ` O prazo dado pelo sistema da casa é: ${d.prazo}.` : ""}\n\nA garantia é feita diretamente no sistema da casa, nunca pela The World Keys:${d.link ? `\n${d.link}` : " pelo link que a casa lhe enviou."}\n\nSe preferir outra casa sem essa exigência, responda a este e-mail e eu proponho opções do mesmo nível.\n\nAria\nThe World Keys`,
  }),
  en: (d, data, hora) => ({
    assunto: `${d.restaurante} asks for a card guarantee — ${data}`,
    corpo: `Hello ${d.nome},\n\n${d.restaurante} uses ${d.sistema} and asks for a card guarantee to hold the table on ${data} at ${hora}.${d.prazo ? ` The deadline given by the restaurant's system is: ${d.prazo}.` : ""}\n\nThe guarantee is made directly in the restaurant's system, never through The World Keys:${d.link ? `\n${d.link}` : " via the link the restaurant sent you."}\n\nIf you prefer another restaurant without this requirement, reply to this e-mail and I will suggest options of the same level.\n\nAria\nThe World Keys`,
  }),
  es: (d, data, hora) => ({
    assunto: `${d.restaurante} pide una garantía con tarjeta — ${data}`,
    corpo: `Hola, ${d.nome}.\n\n${d.restaurante} usa el sistema ${d.sistema} y pide una garantía con tarjeta para mantener la mesa del ${data} a las ${hora}.${d.prazo ? ` El plazo indicado por el sistema del restaurante es: ${d.prazo}.` : ""}\n\nLa garantía se hace directamente en el sistema del restaurante, nunca a través de The World Keys:${d.link ? `\n${d.link}` : " mediante el enlace que el restaurante le envió."}\n\nSi prefiere otro restaurante sin este requisito, responda a este correo y le propongo opciones del mismo nivel.\n\nAria\nThe World Keys`,
  }),
  fr: (d, data, hora) => ({
    assunto: `${d.restaurante} demande une garantie par carte — ${data}`,
    corpo: `Bonjour ${d.nome},\n\n${d.restaurante} utilise le système ${d.sistema} et demande une garantie par carte pour maintenir la table du ${data} à ${hora}.${d.prazo ? ` Le délai indiqué par le système de l'établissement est : ${d.prazo}.` : ""}\n\nLa garantie se fait directement dans le système de l'établissement, jamais via The World Keys :${d.link ? `\n${d.link}` : " par le lien que l'établissement vous a envoyé."}\n\nSi vous préférez une autre maison sans cette exigence, répondez à cet e-mail et je vous propose des options du même niveau.\n\nAria\nThe World Keys`,
  }),
  it: (d, data, hora) => ({
    assunto: `${d.restaurante} chiede una garanzia con carta — ${data}`,
    corpo: `Buongiorno ${d.nome},\n\n${d.restaurante} usa il sistema ${d.sistema} e chiede una garanzia con carta per mantenere il tavolo del ${data} alle ${hora}.${d.prazo ? ` Il termine indicato dal sistema del ristorante è: ${d.prazo}.` : ""}\n\nLa garanzia si fa direttamente nel sistema del ristorante, mai tramite The World Keys:${d.link ? `\n${d.link}` : " con il link che il ristorante le ha inviato."}\n\nSe preferisce un altro ristorante senza questo requisito, risponda a questa e-mail e le propongo opzioni dello stesso livello.\n\nAria\nThe World Keys`,
  }),
  de: (d, data, hora) => ({
    assunto: `${d.restaurante} bittet um eine Kartengarantie — ${data}`,
    corpo: `Guten Tag ${d.nome},\n\n${d.restaurante} nutzt das System ${d.sistema} und bittet um eine Kartengarantie, um den Tisch am ${data} um ${hora} zu halten.${d.prazo ? ` Die vom System des Restaurants genannte Frist: ${d.prazo}.` : ""}\n\nDie Garantie erfolgt direkt im System des Restaurants, nie über The World Keys:${d.link ? `\n${d.link}` : " über den Link, den das Restaurant Ihnen geschickt hat."}\n\nWenn Sie ein anderes Restaurant ohne diese Anforderung bevorzugen, antworten Sie auf diese E-Mail, und ich schlage Ihnen Optionen desselben Niveaus vor.\n\nAria\nThe World Keys`,
  }),
};

/** O sistema da casa exige cartão: o cliente conclui lá; nada passa pela TWK. O prazo é o do sistema, citado literal. */
export function cartaCartaoExigidoAoCliente(idioma: BaseLang, d: DadosCartao): { assunto: string; corpo: string } {
  const f = CARTAO[idioma] ?? CARTAO.en;
  return f(d, dataPorExtenso(d.data, idioma), horaAmPm(d.hora));
}

export const IDIOMAS_FICHA: BaseLang[] = ["pt", "en", "es", "fr", "it", "de"];

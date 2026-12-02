/**
 * ADR-022 (2/12/2026): a fila humana recebe só o jurídico; a casa que exige telefone recebe o telefone; a casa que
 * não abre links recebe a ficha; a recusa da casa vira carta ao cliente com o motivo; o cartão exigido vai ao cliente
 * com o link do sistema da casa. Tudo aqui é função pura.
 */
import "./_env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { decidirEscalacao, motivoJuridico, casaExigeTelefone, casaSemLink, TAGS_HUMANAS, NOTA_ENCERRAMENTO_ADR022 } from "../src/escalacaoRegra.js";
import { fichaReservaParaCasa, cartaRecusaAoCliente, cartaCartaoExigidoAoCliente, limparMotivo, horaAmPm, dataPorExtenso, IDIOMAS_FICHA } from "../src/fichaReserva.js";
import { outboundGate } from "../src/format.js";
import { tools } from "../src/toolSchemas.js";

const WHITE_RABBIT = "We respond by email to reservation requests and we cannot accept without the client's phone number. Our security policy does not allow us to use external links, so we cannot open the request link. Please send the guest's contact number.";

test("só o jurídico vai a uma pessoa: tag JURIDICO ou sinal jurídico no texto, nos seis idiomas", () => {
  assert.deepEqual([...TAGS_HUMANAS], ["JURIDICO", "PAGAMENTO"]);
  assert.equal(decidirEscalacao({ tag: "JURIDICO", summary: "x" }).classe, "humano");
  for (const texto of [
    "Notre avocat vous contactera. Mise en demeure.",
    "Our lawyer will be in touch; this is a formal notice.",
    "Vamos acionar a CNIL por uso indevido dos nossos dados.",
    "Presentaremos una denuncia ante la AEPD.",
    "Il nostro avvocato procederà per vie legali.",
    "Wir werden unseren Anwalt einschalten und Klage einreichen.",
    "A journalist from Le Monde is writing about your platform.",
    "You are using our trademark without authorisation.",
  ]) {
    const d = decidirEscalacao({ tag: "REMOCAO_LISTAGEM", summary: "pedido", texto });
    assert.equal(d.classe, "humano", texto);
    assert.equal(d.tag, "JURIDICO");
    assert.equal(d.dono, "fundador");
    assert.ok(motivoJuridico(texto));
  }
});

test("o resto vira telemetria (nasce encerrada com nota) ou caso do MAESTRO; nunca fila humana", () => {
  for (const tag of ["RESPONDER", "PARCEIRO_B2B", "PEDIDO_ESPECIAL", "URGENTE", "PENDENTE_12H", "MODIFICACAO", "ACESSIBILIDADE", "ATRASADO", "ALTA", ""]) {
    const d = decidirEscalacao({ tag, summary: "resposta retida duas vezes na revisão", texto: WHITE_RABBIT });
    assert.equal(d.classe, "telemetria", tag);
    assert.match(d.nota ?? "", /ADR-022/);
    assert.equal(d.dono, null);
  }
  const rem = decidirEscalacao({ tag: "REMOCAO_LISTAGEM", summary: "Kitchen6 pede remoção da listagem", texto: "Please remove our listing from your site." });
  assert.equal(rem.classe, "agente"); assert.equal(rem.tag, "REMOCAO_LISTAGEM"); assert.equal(rem.dono, "MAESTRO");
  const cor = decidirEscalacao({ tag: "correcao_listagem", summary: "horário errado" });
  assert.equal(cor.classe, "agente"); assert.equal(cor.tag, "CORRECAO_LISTAGEM");
  const pag = decidirEscalacao({ tag: "PAGAMENTO", summary: "cartão exigido e carta não saiu" });
  assert.equal(pag.classe, "humano"); assert.equal(pag.tag, "PAGAMENTO");
  assert.match(NOTA_ENCERRAMENTO_ADR022, /2\/12\/2026/);
});

test("sinais da casa: exige telefone / não abre links (caso White Rabbit), sem falso positivo em aceite comum", () => {
  assert.equal(casaExigeTelefone(WHITE_RABBIT), true);
  assert.equal(casaSemLink(WHITE_RABBIT), true);
  assert.equal(casaExigeTelefone("Merci de nous communiquer le numéro de téléphone du client, sans quoi nous ne pouvons pas accepter."), true);
  assert.equal(casaSemLink("Notre politique de sécurité interdit l'ouverture de liens externes."), true);
  assert.equal(casaExigeTelefone("Great, we confirm the table for 4 at 8 PM. See you then!"), false);
  assert.equal(casaSemLink("Great, we confirm the table for 4 at 8 PM. See you then!"), false);
  assert.equal(casaExigeTelefone("Our phone number is +33 1 23 45 67 89 if the guest needs us."), false);
});

test("ficha da reserva à casa: hora em AM/PM, telefone só quando pedido, pergunta única, e passa pela porta nos 6 idiomas", () => {
  const base = { codigo: "VK6BEDL6", cliente: "Léa Martin", data: "2026-12-05", hora: "19:30", pessoas: 4, pedido: "Anniversaire", restaurante: "White Rabbit" };
  for (const idioma of IDIOMAS_FICHA) {
    const sem = fichaReservaParaCasa(idioma, base);
    assert.ok(sem.includes("VK6BEDL6") && sem.includes("Léa Martin") && sem.includes("7:30 PM") && sem.includes("Anniversaire"), idioma);
    assert.ok(!/\+33|06 12/.test(sem));
    const com = fichaReservaParaCasa(idioma, { ...base, telefone: "+33 6 12 34 56 78" });
    assert.ok(com.includes("+33 6 12 34 56 78"), idioma);
    assert.equal(com.split("\n").length, sem.split("\n").length + 1);
    assert.equal(outboundGate(com).ok, true, `${idioma}: ${outboundGate(com).motivo}`);
    assert.ok(!/\d{1,2}h\d{2}|19:30/.test(com), "hora 24h vazou");
  }
  assert.equal(horaAmPm("00:05"), "12:05 AM"); assert.equal(horaAmPm("12:00"), "12:00 PM"); assert.equal(horaAmPm("x"), "x");
  assert.equal(dataPorExtenso("2026-12-05", "en"), "December 5, 2026"); assert.equal(dataPorExtenso("2026-12-05", "fr"), "5 décembre 2026");
});

test("carta de recusa ao cliente: motivo da casa em uma frase, sem e-mail nem telefone, sem prazo; passa pela porta nos 6 idiomas", () => {
  const motivo = limparMotivo("  Fully booked that night — call us at +33 1 23 45 67 89 or write to chef@whiterabbit.ru\n\n");
  assert.equal(motivo, "Fully booked that night — call us at or write to.");
  assert.ok(!/@|\+33/.test(motivo));
  assert.equal(limparMotivo("").length, 2);
  for (const idioma of IDIOMAS_FICHA) {
    const c = cartaRecusaAoCliente(idioma, { nome: "Léa", restaurante: "White Rabbit", data: "2026-12-05", hora: "19:30", motivo: "Fully booked that night", linkAlternativas: "https://theworldkeys.com/users/reservations" });
    assert.ok(c.corpo.includes("Fully booked that night.") && c.corpo.includes("7:30 PM") && c.corpo.includes("Léa"), idioma);
    const porta = outboundGate(c.corpo);
    assert.equal(porta.ok, true, `${idioma}: ${porta.motivo}`);
  }
});

test("cartão exigido: o cliente recebe o link do sistema da casa e o prazo literal; nada passa pela TWK; porta com prazo permitido", () => {
  for (const idioma of IDIOMAS_FICHA) {
    const c = cartaCartaoExigidoAoCliente(idioma, { nome: "Kristy", restaurante: "Pierluigi", data: "2026-11-24", hora: "19:30", sistema: "SevenRooms", link: "https://sevenrooms.com/reservations/abc", prazo: "18:17 28 October" });
    assert.ok(c.corpo.includes("https://sevenrooms.com/reservations/abc") && c.corpo.includes("18:17 28 October") && c.corpo.includes("SevenRooms") && c.corpo.includes("7:30 PM"), idioma);
    assert.ok(/The World Keys/.test(c.corpo));
    assert.equal(outboundGate(c.corpo, undefined, { prazoPermitido: true }).ok, true, idioma);
  }
  const semLink = cartaCartaoExigidoAoCliente("en", { nome: "Kristy", restaurante: "Pierluigi", data: "2026-11-24", hora: "19:30", sistema: "SevenRooms", link: null, prazo: null });
  assert.ok(semLink.corpo.includes("via the link the restaurant sent you"));
});

test("schema das ferramentas: escalate_to_human só com JURIDICO e casos do MAESTRO; a ficha à casa existe", () => {
  const esc = tools.find((t) => t.name === "escalate_to_human") as { input_schema: { properties: { tag: { enum: string[] } } } };
  assert.deepEqual(esc.input_schema.properties.tag.enum, ["JURIDICO", "REMOCAO_LISTAGEM", "CORRECAO_LISTAGEM"]);
  const ficha = tools.find((t) => t.name === "send_reservation_details_to_venue") as { input_schema: { required: string[]; properties: Record<string, unknown> } };
  assert.ok(ficha);
  assert.deepEqual(ficha.input_schema.required, ["reservation_code", "language", "reason"]);
  assert.ok("include_phone" in ficha.input_schema.properties);
});

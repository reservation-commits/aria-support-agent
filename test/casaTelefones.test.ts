import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_DESTINATARIOS_POR_CASA,
  TABELA_LIGACAO,
  escolherCasaPrincipal,
  filtrarDestinatariosCasa,
  sqlCasaMarcada,
  sqlCasasDoNumero,
  sqlDestinatariosCasa,
  type LinhaDestinatarioCasa,
} from "../src/casaTelefones.js";

// Caso real de 10/11/2026: GIULIA (250029), KALAMATA (281656) e YACATAN (250091) atendem o mesmo celular.
const CELULAR_DO_GRUPO = "+33626123871";

const linha = (o: Partial<LinhaDestinatarioCasa> = {}): LinhaDestinatarioCasa => ({
  phone: CELULAR_DO_GRUPO,
  idioma: "fr",
  pais: "FR",
  whatsapp_reservas: true,
  outbound_opted_out: false,
  whatsapp_indisponivel: false,
  origem: "ligacao",
  ...o,
});

test("v26: a ligação casa⇄telefone marcada recebe (KALAMATA e YACATAN pelo celular de GIULIA)", () => {
  const d = filtrarDestinatariosCasa([linha({ origem: "ligacao" })]);
  assert.deepEqual(d, [{ phone: CELULAR_DO_GRUPO, idioma: "fr", pais: "FR", origem: "ligacao" }]);
});

test("v26: o PARAR do telefone bloqueia o número em TODAS as casas (a trava é do telefone, não da casa)", () => {
  // A mesma linha de telefone (outbound_opted_out) chega a cada casa pela junção por phone.
  for (const origem of ["ligacao", "legado"] as const) {
    assert.deepEqual(filtrarDestinatariosCasa([linha({ origem, outbound_opted_out: true })]), []);
  }
});

test("v26: a lista de bloqueio (whatsapp_indisponivel) também vale para todas as casas do número", () => {
  for (const origem of ["ligacao", "legado"] as const) {
    assert.deepEqual(filtrarDestinatariosCasa([linha({ origem, whatsapp_indisponivel: true })]), []);
  }
  // Coluna ausente (deploy antigo) não bloqueia — mesma regra da v19.
  assert.equal(filtrarDestinatariosCasa([linha({ whatsapp_indisponivel: null })]).length, 1);
});

test("v26: ligação desligada (whatsapp_reservas=false) não recebe, mesmo que o telefone esteja são", () => {
  assert.deepEqual(filtrarDestinatariosCasa([linha({ whatsapp_reservas: false })]), []);
});

test("v26: o mesmo número em ligação e em linha legada conta UMA vez, e a ligação vence", () => {
  const d = filtrarDestinatariosCasa([linha({ origem: "legado", idioma: "en" }), linha({ origem: "ligacao", idioma: "fr" })]);
  assert.equal(d.length, 1);
  assert.equal(d[0].origem, "ligacao");
  assert.equal(d[0].idioma, "fr");
});

test("v26: teto de números por casa continua 3", () => {
  const muitos = Array.from({ length: 5 }, (_, i) => linha({ phone: `+3360000000${i}` }));
  assert.equal(MAX_DESTINATARIOS_POR_CASA, 3);
  assert.equal(filtrarDestinatariosCasa(muitos).length, 3);
});

test("v26: sem a tabela de ligação, o SQL é o da v25 (só aria_contact_consent por restaurant_id)", () => {
  const sql = sqlDestinatariosCasa(false);
  assert.ok(!sql.includes(TABELA_LIGACAO));
  assert.match(sql, /aria_contact_consent c/);
  assert.match(sql, /c\.tipo = 'estabelecimento' AND c\.restaurant_id = \$1/);
  const marcada = sqlCasaMarcada(false);
  assert.ok(!marcada.includes(TABELA_LIGACAO));
  assert.match(marcada, /^EXISTS \(/);
});

test("v26: com a tabela de ligação, o SQL une as duas fontes e tira as travas SEMPRE de aria_contact_consent por phone", () => {
  const sql = sqlDestinatariosCasa(true);
  assert.ok(sql.includes(`FROM ${TABELA_LIGACAO} v`));
  assert.match(sql, /JOIN public\.aria_contact_consent c ON c\.phone = v\.phone/);
  assert.match(sql, /COALESCE\(c\.outbound_opted_out, false\) AS outbound_opted_out/);
  assert.match(sql, /c\.whatsapp_indisponivel/);
  assert.match(sql, /UNION ALL/);
  // A linha legada só entra quando não há ligação para o mesmo par (casa, telefone).
  assert.match(sql, /NOT EXISTS \(SELECT 1 FROM public\.aria_venue_phones v2\s+WHERE v2\.restaurant_id = c\.restaurant_id AND v2\.phone = c\.phone\)/);
  // E a ligação devolve a marcação DELA (v.whatsapp_reservas), nunca a da linha legada.
  assert.match(sql, /v\.whatsapp_reservas, COALESCE\(c\.outbound_opted_out/);
});

test("v26: 'casa marcada' das varreduras olha a ligação E a linha legada, com as mesmas travas do telefone", () => {
  const sql = sqlCasaMarcada(true, "r");
  assert.match(sql, /^\(EXISTS \(SELECT 1 FROM public\.aria_venue_phones v/);
  assert.match(sql, /v\.restaurant_id = r\.restaurant_id AND v\.whatsapp_reservas/);
  assert.match(sql, / OR EXISTS \(SELECT 1 FROM public\.aria_contact_consent c/);
  assert.equal((sql.match(/COALESCE\(c\.outbound_opted_out, false\) = false/g) ?? []).length, 2, "o PARAR trava nos dois ramos");
  assert.equal((sql.match(/COALESCE\(c\.whatsapp_indisponivel, false\) = false/g) ?? []).length, 2, "a lista de bloqueio trava nos dois ramos");
  assert.match(sql, /NOT EXISTS \(SELECT 1 FROM public\.aria_venue_phones v2/);
  // O alias da reserva é parametrizável (agenda usa `r` também, mas não se assume).
  assert.match(sqlCasaMarcada(true, "s"), /v\.restaurant_id = s\.restaurant_id/);
});

test("v26: as casas de um número — legada primeiro, depois as ligações marcadas", () => {
  const sem = sqlCasasDoNumero(false);
  assert.ok(!sem.includes(TABELA_LIGACAO));
  assert.match(sem, /LIMIT 1/);
  const com = sqlCasasDoNumero(true);
  assert.match(com, /c\.phone = \$1 AND c\.tipo = 'estabelecimento'/);
  assert.match(com, /v\.phone = \$1 AND v\.whatsapp_reservas/);
  assert.match(com, /ORDER BY ordem, updated_at DESC/);
});

test("v26: casa principal = a linha legada (GIULIA); as outras (KALAMATA, YACATAN) vão no aviso de sistema", () => {
  const escolha = escolherCasaPrincipal([
    { restaurant_id: "250029", nome: "GIULIA", cidade: "Paris", origem: "legado" },
    { restaurant_id: "250029", nome: "GIULIA", cidade: "Paris", origem: "ligacao" }, // também ligada: não repete
    { restaurant_id: "281656", nome: "KALAMATA", cidade: "Paris", origem: "ligacao" },
    { restaurant_id: "250091", nome: "YACATAN", cidade: "Paris", origem: "ligacao" },
  ]);
  assert.ok(escolha);
  assert.equal(escolha.principal.restaurant_id, "250029");
  assert.deepEqual(escolha.outras.map((c) => c.restaurant_id), ["281656", "250091"]);
});

test("v26: sem linha legada, a ligação mais recente é a principal; sem casa nenhuma, null", () => {
  const escolha = escolherCasaPrincipal([
    { restaurant_id: "281656", nome: "KALAMATA", cidade: "Paris", origem: "ligacao" },
    { restaurant_id: "250091", nome: "YACATAN", cidade: "Paris", origem: "ligacao" },
  ]);
  assert.equal(escolha?.principal.restaurant_id, "281656");
  assert.equal(escolha?.outras.length, 1);
  assert.equal(escolherCasaPrincipal([]), null);
  assert.equal(escolherCasaPrincipal([{ restaurant_id: null, nome: null, cidade: null, origem: "legado" }]), null);
});

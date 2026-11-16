import { test } from "node:test";
import assert from "node:assert/strict";
import { criarLimitador, horaAvisoEquipe, lerEquipe, validarPedido } from "../src/alertaEquipeRegra.js";

const EQUIPE = lerEquipe("julien=+33 7 00 00 00 01, Márlon = +55 (11) 90000-0002 ; lixo, x=1");

test("lista da equipe: nome sem acento em minúsculas, número sem espaços; linha ruim é ignorada", () => {
  assert.deepEqual(EQUIPE, { julien: "+33700000001", marlon: "+5511900000002" });
  assert.deepEqual(lerEquipe(""), {});
});

test("pedido: só nome da lista, nunca número; sistema, situação e evento obrigatórios", () => {
  const ok = validarPedido({ destinatario: "Julien", sistema: "Instagram @wantedchauffeur", situacao: "Tem um pedido de reserva não respondido nesse post: https://www.instagram.com/reel/A1/", evento: "ig-reserva:c1" }, EQUIPE);
  assert.ok(ok.ok);
  if (ok.ok) assert.equal(ok.pedido.destinatario, "julien");
  const numero = validarPedido({ destinatario: "+33612345678", sistema: "x", situacao: "y", evento: "e" }, EQUIPE);
  assert.equal(numero.ok, false, "número direto não passa: só nomes da equipe");
  assert.equal(validarPedido({ destinatario: "julien", sistema: "x", situacao: "", evento: "e" }, EQUIPE).ok, false);
  assert.equal(validarPedido({ destinatario: "julien", sistema: "x", situacao: "y" }, EQUIPE).ok, false);
  assert.equal(validarPedido(null, EQUIPE).ok, false);
});

test("pedido: quebra de linha e tabulação viram espaço (a Meta recusa parâmetro com elas)", () => {
  const r = validarPedido({ destinatario: "julien", sistema: "a\nb", situacao: "linha 1\n\tlinha 2", evento: "e" }, EQUIPE);
  assert.ok(r.ok);
  if (r.ok) { assert.equal(r.pedido.sistema, "a b"); assert.equal(r.pedido.situacao, "linha 1 linha 2"); }
});

test("limitador: mesmo evento uma vez em 24 h, teto por pessoa por hora", () => {
  const lim = criarLimitador(2);
  const p = (evento: string) => ({ destinatario: "julien", sistema: "s", situacao: "t", evento });
  const t0 = Date.parse("2026-11-14T10:00:00Z");
  assert.equal(lim.avaliar(p("a"), t0), "ok"); lim.registrar(p("a"), t0);
  assert.equal(lim.avaliar(p("a"), t0 + 60_000), "repetido");
  assert.equal(lim.avaliar(p("b"), t0 + 60_000), "ok"); lim.registrar(p("b"), t0 + 60_000);
  assert.equal(lim.avaliar(p("c"), t0 + 120_000), "teto");
  assert.equal(lim.avaliar(p("c"), t0 + 3_700_000), "ok", "passada uma hora, o teto libera");
  assert.equal(lim.avaliar(p("a"), t0 + 25 * 3_600_000), "ok", "passadas 24 h, o mesmo evento pode voltar");
});

test("hora do aviso em AM/PM, horário de Paris", () => {
  assert.equal(horaAvisoEquipe(new Date("2026-11-14T18:31:00Z")), "14/11 7:31 PM (Paris)");
  assert.equal(horaAvisoEquipe(new Date("2026-11-15T08:05:00Z")), "15/11 9:05 AM (Paris)");
});

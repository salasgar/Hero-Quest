/**
 * El reductor: `aplicarAccion(estado, accion) → { estado, eventos }`.
 *
 * Es una función pura. Nunca muta lo que recibe, no tira dados por su cuenta
 * fuera del generador con semilla que lleva el estado, y no sabe nada de React.
 * De ahí salen tres cosas que importan mucho jugando con niños:
 *
 *  - **Deshacer**: basta con rehacer la partida desde el principio con una
 *    acción menos. Con la semilla dentro del estado, sale idéntica.
 *  - **Guardar y reanudar**: el estado es JSON y nada más.
 *  - **Tests**: se comprueba una regla sin levantar ni un píxel de interfaz.
 *
 * Las acciones ilegales no lanzan excepciones: devuelven `{ ok: false, motivo }`
 * para que la interfaz pueda explicar por qué no se puede hacer eso.
 */

import { celdasDeSala, salaEn } from "../data/board-base";
import { HECHIZOS } from "../data/spells";
import { BARAJA_TESOROS, cartaDeTesoro, esPocion, MAZO_COMPLETO, type CartaTesoro } from "../data/treasure";
import { MONSTRUOS, poderDe } from "../data/monsters";
import { HEROES, puedeLlevar } from "../data/heroes";
import { EQUIPO } from "../data/equipment";
import { celdaLibre, celdasQueAbren, figuraPorId, pasoAbierto, rutaHasta, vuela } from "./board";
import { vecinas as vecinasDelTablero } from "../data/board-base";
import {
  armaADistanciaDe,
  fosoAbierto,
  modoDeAtaqueContra,
  resolverAtaque,
  resolverDanoDirecto,
} from "./combat";
import { tirarD6, tirarDadoCombate, tirarDadosCombate, tirarMovimiento as tirarDadosMovimiento } from "./dice";
import { conMonstruosEnTablero, conPuertasVistas, puedeVer, salasDeLaPuerta } from "./vision";
import {
  claveCelda,
  esHeroe,
  mismaCelda,
  sonAdyacentes,
  type Accion,
  type Actor,
  type Celda,
  type EstadoPartida,
  type Evento,
  type Figura,
  type Heroe,
  type IdFigura,
  type IdSala,
  type Monstruo,
  type Resultado,
  type Trampa,
} from "./types";

// ------------------------------------------------------------ consultas

export const actorActual = (e: EstadoPartida): Actor => e.turno.orden[e.turno.indice]!;

export const esTurnoDeZargon = (e: EstadoPartida): boolean => actorActual(e) === "zargon";

/** La figura que está actuando: el héroe de turno, o el monstruo activo. */
export function figuraActiva(e: EstadoPartida): Figura | null {
  if (esTurnoDeZargon(e)) {
    return e.turno.monstruoActivo ? (figuraPorId(e, e.turno.monstruoActivo) ?? null) : null;
  }
  return figuraPorId(e, actorActual(e)) ?? null;
}

const vivos = <T extends { cuerpo: number }>(xs: readonly T[]): T[] => xs.filter((f) => f.cuerpo > 0);

/**
 * Monstruos que Zargon puede activar, dados los que ya han terminado.
 *
 * Vive aquí y no en `selectors.ts` porque de ahí lo consumen tres sitios —el
 * selector de la pantalla, la guarda de `activarMonstruo` y el cierre del turno
 * de Zargon— y `selectors.ts` importa de este fichero, no al revés. Estaba
 * copiado en los tres, y el tercero es el que se olvidaba: si el cierre del
 * turno cuenta monstruos que la pantalla no ofrece, el turno de Zargon no
 * termina nunca y la partida se queda parada.
 *
 * `monstruosEnTablero` es la condición nueva (reglamento p. 11: solo se mueve lo
 * que está puesto sobre el tablero). Las otras tres ya estaban.
 */
export function monstruosActivables(
  e: EstadoPartida,
  hechos: readonly IdFigura[] = e.turno.monstruosHechos,
): Monstruo[] {
  return vivos(e.monstruos).filter(
    (m) =>
      e.monstruosEnTablero.includes(m.id) &&
      !hechos.includes(m.id) &&
      !m.dormido &&
      !m.pierdeTurno,
  );
}

const movimientoDe = (f: Figura): number =>
  f.tipo === "monstruo" ? MONSTRUOS[f.especie].movimiento : 0;

// ------------------------------------------------------------ utilidades

const fallo = (motivo: string): Resultado => ({ ok: false, motivo });

/** Copia superficial con los héroes y monstruos sustituidos por su versión nueva. */
function conFigura(e: EstadoPartida, f: Figura): EstadoPartida {
  return f.tipo === "heroe"
    ? { ...e, heroes: e.heroes.map((h) => (h.id === f.id ? (f as Heroe) : h)) }
    : { ...e, monstruos: e.monstruos.map((m) => (m.id === f.id ? (f as Monstruo) : m)) };
}

/**
 * Dato para el evento: el narrador recibe el estado de después del golpe, y
 * `aplicarDano` apaga `dormido` al morir, así que solo el evento puede decir
 * si el objetivo dormía cuando lo golpearon. Solo se escribe cuando es verdad.
 */
function marcaDormido(f: Figura): { objetivoDormido?: true } {
  return f.tipo === "monstruo" && f.dormido ? { objetivoDormido: true } : {};
}

function aplicarDano(e: EstadoPartida, f: Figura, dano: number): [EstadoPartida, Evento[]] {
  if (dano <= 0) return [e, []];
  const cuerpo = Math.max(0, f.cuerpo - dano);
  // La piel de piedra se resquebraja con el primer golpe que pasa: por eso su
  // duración cuelga del daño y no del reloj del turno. Una figura derrotada,
  // en cambio, no arrastra ningún hechizo: sin esto, un monstruo dormido
  // (Sueño) y matado después seguía tirando el dado de «se despierta» sobre
  // un cadáver, turnos después de caer.
  const herida = {
    ...f,
    cuerpo,
    efectos: cuerpo === 0 ? [] : f.efectos.filter((x) => x.duracion !== "hastaRecibirDano"),
    ...(cuerpo === 0 && f.tipo === "monstruo" ? { dormido: false, pierdeTurno: false } : {}),
  } as Figura;
  const eventos: Evento[] = [];
  let estado = conFigura(e, herida);
  if (herida.cuerpo === 0) eventos.push({ tipo: "figuraDerrotada", figura: herida.id });
  return [estado, eventos];
}

/**
 * Revela una sala: se apunta como vista y se anuncian sus monstruos.
 *
 * Los que esperan en emboscada (T50) **se entierran aquí**, en el mismo paso:
 * salen de `monstruos` a `emboscadas`, así que la sala se anuncia sin ellos y
 * a partir de ahora nadie los ve, nadie les pega y no ocupan casilla. Es lo
 * que hace que «Sala vacía» sea verdad para quien mira desde la puerta y
 * mentira dos casillas más adentro. Uno que ya estuviera sobre el tablero
 * —visto desde un pasillo, por ejemplo— no se entierra: ya lo han descubierto.
 */
function revelarSala(e: EstadoPartida, sala: string): [EstadoPartida, Evento[]] {
  if (e.salasReveladas.includes(sala)) return [e, []];
  const enLaSala = vivos(e.monstruos).filter((m) => salaEn(m.celda.x, m.celda.y) === sala);
  const emboscados = enLaSala.filter(
    (m) => poderDe(m.especie) === "emboscada" && !e.monstruosEnTablero.includes(m.id),
  );
  const dentro = enLaSala.filter((m) => !emboscados.includes(m));
  return [
    {
      ...e,
      salasReveladas: [...e.salasReveladas, sala],
      monstruos: e.monstruos.filter((m) => !emboscados.includes(m)),
      emboscadas: [...(e.emboscadas ?? []), ...emboscados],
    },
    [
      {
        tipo: "salaRevelada",
        sala,
        texto: e.mision.textosDeSala[sala] ?? null,
        monstruos: dentro.map((m) => m.id),
      },
    ],
  ];
}

/** Los enterrados en esta sala, si los hay. */
const emboscadosEn = (e: EstadoPartida, sala: IdSala): Monstruo[] =>
  (e.emboscadas ?? []).filter((m) => salaEn(m.celda.x, m.celda.y) === sala);

const distanciaAOjo = (a: Celda, b: Celda): number => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);

/**
 * La emboscada (T50): el monstruo enterrado en la sala del héroe emerge y le
 * muerde. **Regla, tal como se lee en la mesa:** el monstruo de arena espera
 * enterrado en su sala sin que nadie lo vea; en cuanto un héroe pisa dentro,
 * emerge en la casilla libre más cercana pegada a ese héroe, lo ataca en el
 * acto y desde entonces juega como los demás. Es una trampa que muerde, y por
 * eso vive en el reductor y no en la IA: no hay decisión que tomar.
 *
 * Fuente: Juan Luis («monstruo de arena... Dale a la imaginación», 2026-09-06);
 * el reglamento no trae esta criatura. Pendiente de su firma en
 * `autorizaciones.md`.
 *
 * Dónde emerge: pegado al héroe en ortogonal, dentro de la sala, en la casilla
 * libre más cercana a donde estaba enterrado, y con el desempate escrito
 * (clave de casilla) para que la jugada sea reproducible. Si el héroe no tiene
 * ningún hueco al lado —rodeado de compañeros y muebles— emerge en la casilla
 * libre de la sala más cercana a él y no muerde: no llega. Si la sala está
 * llena de arriba abajo se queda enterrado, que es un caso que el tablero de
 * cartón no puede dar.
 *
 * El mordisco es un ataque normal (`resolverAtaque`, los dados de la
 * especie contra los del héroe) fuera de turno; no toca el turno de nadie.
 */
function emerger(e: EstadoPartida, sala: IdSala, idHeroe: IdFigura): [EstadoPartida, Evento[]] {
  let estado = e;
  const eventos: Evento[] = [];
  for (const enterrado of emboscadosEn(e, sala)) {
    const heroe = figuraPorId(estado, idHeroe);
    if (!heroe || heroe.cuerpo <= 0) break;

    const porCercania = (a: Celda, b: Celda) =>
      distanciaAOjo(a, enterrado.celda) - distanciaAOjo(b, enterrado.celda) ||
      claveCelda(a).localeCompare(claveCelda(b));
    const pegadas = vecinasDelTablero(heroe.celda)
      .filter((c) => salaEn(c.x, c.y) === sala && celdaLibre(estado, c))
      .sort(porCercania);
    const lejanas = celdasDeSala(sala)
      .filter((c) => celdaLibre(estado, c))
      .sort((a, b) => distanciaAOjo(a, heroe.celda) - distanciaAOjo(b, heroe.celda) || porCercania(a, b));
    const celda = pegadas[0] ?? lejanas[0];
    if (!celda) continue;

    const monstruo: Monstruo = { ...enterrado, celda };
    estado = {
      ...estado,
      monstruos: [...estado.monstruos, monstruo],
      emboscadas: (estado.emboscadas ?? []).filter((m) => m.id !== enterrado.id),
      monstruosEnTablero: [...estado.monstruosEnTablero, monstruo.id],
    };
    eventos.push({ tipo: "emboscada", monstruo: monstruo.id, celda, sobre: heroe.id });

    if (!sonAdyacentes(celda, heroe.celda)) continue;
    const [res, rng] = resolverAtaque(estado, monstruo, heroe);
    estado = { ...estado, rng };
    eventos.push({
      tipo: "ataque",
      atacante: monstruo.id,
      objetivo: heroe.id,
      dadosAtaque: res.dadosAtaque,
      calaveras: res.calaveras,
      dadosDefensa: res.dadosDefensa,
      escudos: res.escudos,
      dano: res.dano,
    });
    const [tras, ev] = aplicarDano(estado, figuraPorId(estado, heroe.id)!, res.dano);
    estado = tras;
    eventos.push(...ev);
  }
  return [estado, eventos];
}

/**
 * Cualquier héroe en pie dentro de una sala con enterrados los despierta. Es
 * la red que cubre las entradas que no pasan por `mover` casilla a casilla
 * —atravesar la roca revela la sala con el héroe ya dentro—; la entrada normal
 * la corta `mover` en la primera casilla, antes de llegar aquí.
 */
function despertarEmboscadas(e: EstadoPartida): [EstadoPartida, Evento[]] {
  let estado = e;
  const eventos: Evento[] = [];
  for (const h of vivos(e.heroes)) {
    const sala = salaEn(h.celda.x, h.celda.y);
    if (sala === null || emboscadosEn(estado, sala).length === 0) continue;
    const [tras, ev] = emerger(estado, sala, h.id);
    estado = tras;
    eventos.push(...ev);
  }
  return [estado, eventos];
}

/** ¿Se ha acabado la partida? Se comprueba tras cada acción. */
function comprobarDesenlace(e: EstadoPartida): [EstadoPartida, Evento[]] {
  if (e.desenlace) return [e, []];

  if (vivos(e.heroes).length === 0) {
    const d = { victoria: false, motivo: "Todos los héroes han caído." };
    return [{ ...e, desenlace: d }, [{ tipo: "finDePartida", ...d }]];
  }

  const obj = e.mision.objetivo;
  // `e.monstruos` conserva a los caídos con cuerpo 0, así que su longitud
  // distingue "los hemos matado a todos" de "esta misión no tenía monstruos".
  // Un enterrado (T50) no está en `monstruos` y sigue en pie: hay que entrar
  // en su sala para acabar con él.
  const enterrados = (e.emboscadas ?? []).length;
  if (obj.clase === "matarATodos" && e.monstruos.length > 0 && vivos(e.monstruos).length === 0 && enterrados === 0) {
    const d = { victoria: true, motivo: "No queda ni un monstruo en pie." };
    return [{ ...e, desenlace: d }, [{ tipo: "finDePartida", ...d }]];
  }
  if (obj.clase === "matarA") {
    const objetivo = figuraPorId(e, obj.figura);
    if (objetivo && objetivo.cuerpo === 0) {
      const d = { victoria: true, motivo: "El objetivo de la misión ha caído." };
      return [{ ...e, desenlace: d }, [{ tipo: "finDePartida", ...d }]];
    }
  }
  if (obj.clase === "llegarA") {
    const alguien = vivos(e.heroes).some((h) => obj.celdas.some((c) => mismaCelda(c, h.celda)));
    if (alguien) {
      const d = { victoria: true, motivo: "Un héroe ha alcanzado el objetivo." };
      return [{ ...e, desenlace: d }, [{ tipo: "finDePartida", ...d }]];
    }
  }
  if (obj.clase === "recuperar" && e.objetoRecuperado) {
    const d = { victoria: true, motivo: `Los héroes tienen ${obj.objeto}. Misión cumplida.` };
    return [{ ...e, desenlace: d }, [{ tipo: "finDePartida", ...d }]];
  }
  if (obj.clase === "salir") {
    const todos =
      vivos(e.heroes).length > 0 &&
      vivos(e.heroes).every((h) => e.mision.entrada.some((c) => mismaCelda(c, h.celda)));
    if (todos) {
      const d = { victoria: true, motivo: "Los héroes han salido de la mazmorra." };
      return [{ ...e, desenlace: d }, [{ tipo: "finDePartida", ...d }]];
    }
  }
  return [e, []];
}

/**
 * Envoltorio final: apunta lo que el grupo acaba de descubrir —puertas y
 * monstruos—, comprueba el desenlace y añade los eventos al registro.
 *
 * Se actualizan aquí, y no en cada acción que pueda descubrirlos, porque este es
 * el único embudo por el que pasan todas las acciones legales sin excepción:
 * mover, abrir, atravesar la roca y lo que venga después. La lista de sitios
 * siempre se queda corta. Y va **después** de revelar la sala, que ocurre dentro
 * de la acción: al revés, la puerta recién abierta y los monstruos de dentro
 * tardarían un turno en aparecer.
 */
function terminar(e: EstadoPartida, eventos: Evento[]): Resultado {
  let estado = conMonstruosEnTablero(conPuertasVistas(e));

  // Los enterrados (T50) también pasan por el embudo: un héroe que aparece
  // dentro de su sala por cualquier camino los despierta.
  const [conEmboscadas, mordiscos] = despertarEmboscadas(estado);
  estado = conEmboscadas;
  eventos = [...eventos, ...mordiscos];

  // Una acción puede matar a quien la hace —un peligro al buscar tesoro, un
  // bloque que le cae encima al moverse—, sin ser ninguna de las que ya
  // acaban el turno por sí solas. Un héroe a cuerpo 0 no tiene nada más que
  // hacer con lo que le quedara de turno: se cierra aquí, en el embudo por el
  // que pasan todas las acciones, para no repetir la comprobación en cada una.
  if (!esTurnoDeZargon(estado)) {
    const activo = figuraActiva(estado);
    if (activo && esHeroe(activo) && activo.cuerpo <= 0 && !estado.turno.movimientoCerrado) {
      estado = {
        ...estado,
        turno: { ...estado.turno, haActuado: true, movimientoCerrado: true, movimientoRestante: 0 },
      };
    }
  }

  const [conDesenlace, masEventos] = comprobarDesenlace(estado);
  const todos = [...eventos, ...masEventos];
  return { ok: true, estado: { ...conDesenlace, registro: [...conDesenlace.registro, ...todos] }, eventos: todos };
}

// ------------------------------------------------------------ trampas

/**
 * Lo que hay en una casilla que pueda hacerle algo a quien la pisa: una trampa
 * sin gastar, o un foso ya abierto. El foso disparado no es una trampa gastada,
 * es un agujero que se queda toda la misión y sigue tragándose a quien se mete
 * o falla el salto (reglamento p. 19: «once a pit trap has been sprung, the
 * hole in the ground, though dangerous, can be jumped»). La lanza gastada ya
 * no existe («gone forever», p. 18) y el bloque caído es una casilla cegada.
 */
const trampaEn = (e: EstadoPartida, c: Celda): Trampa | undefined =>
  e.trampas.find((t) => (!t.gastada || fosoAbierto(t)) && mismaCelda(t.celda, c));

/**
 * Efecto de que una trampa salte sobre una figura, según su tipo (reglamento
 * pp. 17-18): el foso hace 1 de daño y acaba el turno; la lanza tira 1 dado de
 * combate y solo hiere —y acaba el turno— con calavera, si no se esquiva y se
 * sigue andando; el bloque tira 3 dados sin defensa, una herida por calavera,
 * y ciega la casilla para siempre.
 *
 * `calaveraYaTirada`: la trampa salta porque una tirada previa —el salto o el
 * desarme, p. 19— sacó calavera. Esa calavera ya es la de la lanza: no se tira
 * otra vez, hiere.
 *
 * Devuelve si el movimiento se corta ahí, si además se acaba el turno y si la
 * figura tiene que retroceder: el bloque que cae ciega la casilla, así que
 * quien lo dispara no puede quedarse encima; vuelve a la casilla de la que
 * venía. El reglamento (p. 18) deja elegir entre seguir adelante o volver;
 * aquí se vuelve siempre, que es lo que se puede decidir sin una acción nueva.
 */
function dispararTrampa(
  e: EstadoPartida,
  t: Trampa,
  f: Figura,
  calaveraYaTirada = false,
): [EstadoPartida, Evento[], { corta: boolean; terminaTurno: boolean; retrocede: boolean }] {
  let estado = { ...e, trampas: e.trampas.map((x) => (x.id === t.id ? { ...x, gastada: true, descubierta: true } : x)) };
  let dados: import("./dice").CaraCombate[] = [];
  if (t.tipo === "lanza" && !calaveraYaTirada) {
    const [cara, rng] = tirarDadoCombate(estado.rng);
    estado = { ...estado, rng };
    dados = [cara];
  } else if (t.tipo === "bloque") {
    const [caras, rng] = tirarDadosCombate(estado.rng, 3);
    estado = { ...estado, rng };
    dados = caras;
  }
  const dano =
    t.tipo === "foso"
      ? 1
      : t.tipo === "lanza"
        ? calaveraYaTirada || dados[0] === "calavera"
          ? 1
          : 0
        : dados.filter((d) => d === "calavera").length;

  const eventos: Evento[] = [
    { tipo: "trampaDisparada", trampa: t.id, tipoTrampa: t.tipo, figura: f.id, dano, dados, yaAbierta: t.gastada },
  ];
  const actual = figuraPorId(estado, f.id)!;
  const [trasDano, evDano] = aplicarDano(estado, actual, dano);
  estado = trasDano;
  eventos.push(...evDano);

  if (t.tipo === "bloque") {
    // El bloque cae y ciega la casilla para el resto de la misión.
    estado = { ...estado, celdasBloqueadas: [...estado.celdasBloqueadas, t.celda] };
  }
  // La lanza esquivada deja seguir («You may then continue with your move»,
  // p. 18). El foso («This ends your turn», p. 17) y la lanza que acierta
  // (p. 18) acaban el turno entero. El bloque corta el movimiento y el
  // reglamento no dice que acabe el turno al pisarlo.
  const corta = t.tipo !== "lanza" || dano > 0;
  return [estado, eventos, { corta, terminaTurno: corta && t.tipo !== "bloque", retrocede: t.tipo === "bloque" }];
}

// ------------------------------------------------------------ el reductor

export function aplicarAccion(estado: EstadoPartida, accion: Accion): Resultado {
  if (estado.desenlace) return fallo("La partida ya ha terminado.");

  switch (accion.tipo) {
    case "tirarMovimiento":
      return tirarMovimientoAccion(estado, accion.dados);
    case "activarMonstruo":
      return activarMonstruo(estado, accion.monstruo);
    case "mover":
      return mover(estado, accion.destino);
    case "abrirPuerta":
      return abrirPuerta(estado, accion.puerta);
    case "atacar":
      return atacar(estado, accion.objetivo, accion.dadosAtaque, accion.dadosDefensa);
    case "buscarTesoro":
      return buscarTesoro(estado);
    case "buscarTrampas":
      return buscarTrampas(estado);
    case "usarPocion":
      return usarPocion(estado, accion.quien, accion.carta, accion.objetivo);
    case "darObjeto":
      return darObjeto(estado, accion.carta, accion.a);
    case "desarmarTrampa":
      return desarmarTrampa(estado, accion.trampa);
    case "lanzarHechizo":
      return lanzarHechizo(estado, accion.hechizo, accion.objetivo, accion.dados);
    case "poderDeMonstruo":
      return poderDeMonstruo(estado, accion.objetivo);
    case "terminarTurno":
      return terminarTurno(estado);
  }
}

// ------------------------------------------------------------ movimiento

function tirarMovimientoAccion(e: EstadoPartida, dados?: [number, number]): Resultado {
  if (esTurnoDeZargon(e)) return fallo("Los monstruos se mueven un número fijo de casillas: no tiran.");
  const heroeDeTurno = figuraPorId(e, actorActual(e));
  if (heroeDeTurno && esHeroe(heroeDeTurno) && heroeDeTurno.cuerpo <= 0)
    return fallo(`${heroeDeTurno.nombre} ha caído: no puede tirar movimiento.`);
  if (e.turno.movimientoTotal !== null) return fallo("Ya has tirado el movimiento este turno.");

  let estado: EstadoPartida = e;
  const eventos: Evento[] = [];

  // La telaraña (T50) se resuelve antes que los dados de movimiento: el héroe
  // enredado tira un dado de combate y solo con calavera sigue atrapado. Si se
  // queda, este turno no hay movimiento que tirar —cero casillas—, pero la
  // acción sigue siendo suya: puede pegarle a la araña, buscar o lanzar. Va
  // antes de los dados y no después para no gastar el generador en una tirada
  // que no vale, y para que el viento veloz se quede guardado para otro turno.
  const enredado = figuraActiva(e);
  if (enredado && esHeroe(enredado) && enredado.efectos.some((x) => x.clase === "enredado")) {
    const [cara, r] = tirarDadoCombate(estado.rng);
    estado = { ...estado, rng: r };
    const logrado = cara !== "calavera";
    eventos.push({ tipo: "tiraParaSoltarse", figura: enredado.id, dado: cara, logrado });
    if (!logrado) {
      return terminar(
        { ...estado, turno: { ...estado.turno, movimientoTotal: 0, movimientoRestante: 0 } },
        eventos,
      );
    }
    estado = conFigura(estado, { ...enredado, efectos: enredado.efectos.filter((x) => x.clase !== "enredado") });
  }

  let rng = estado.rng;
  let tirada: [number, number];
  if (dados) {
    tirada = dados;
  } else {
    const [t, r] = tirarDadosMovimiento(rng);
    tirada = t;
    rng = r;
  }
  const base = tirada[0] + tirada[1];
  const activa = figuraActiva(estado);
  estado = { ...estado, rng };
  let total = base;

  // El viento veloz añade dos dados a la tirada: cuatro en total, que es lo que
  // dice la carta. Los dos de más los tira la aplicación, porque en la mesa ya
  // se han tirado los otros dos.
  const viento = activa?.efectos.find((x) => x.clase === "movimientoExtra");
  if (activa && viento) {
    let extra = 0;
    let r = estado.rng;
    for (let i = 0; i < (viento.dados ?? 2); i++) {
      const [cara, r2] = tirarD6(r);
      r = r2;
      extra += cara;
    }
    estado = conFigura({ ...estado, rng: r }, gastarMovimientoExtra(activa));
    total += extra;
    eventos.push({ tipo: "movimientoExtra", figura: activa.id, casillas: extra });
  }

  // Y la armadura de placas resta: pesa lo que pesa.
  const lastre = activa && esHeroe(activa) ? penalizacionDeMovimiento(activa) : 0;
  total = Math.max(0, total - lastre);

  const turno = { ...estado.turno, movimientoTotal: total, movimientoRestante: total };
  eventos.unshift({ tipo: "tiradaMovimiento", actor: actorActual(e), dados: tirada, total });
  return terminar({ ...estado, turno }, eventos);
}

/** Lo que la armadura le resta a la tirada de movimiento. */
const penalizacionDeMovimiento = (h: Heroe): number =>
  h.equipo.reduce((s, id) => s + (EQUIPO[id].penalizacionMovimiento ?? 0), 0);

function activarMonstruo(e: EstadoPartida, id: IdFigura): Resultado {
  if (!esTurnoDeZargon(e)) return fallo("No es el turno de Zargon.");
  if (e.turno.monstruoActivo) return fallo("Ya hay un monstruo activo: termina su turno primero.");
  if (e.turno.monstruosHechos.includes(id)) return fallo("Ese monstruo ya ha actuado este turno.");
  const m = figuraPorId(e, id);
  if (!m || m.tipo !== "monstruo") return fallo("No existe ese monstruo.");
  if (m.cuerpo <= 0) return fallo("Ese monstruo está derrotado.");
  // Reglamento p. 11: Zargon mueve los monstruos que están sobre el tablero, y
  // ahí solo se ponen los que los héroes han descubierto (p. 12). Antes de eso
  // la figura sigue dentro de la caja.
  if (!e.monstruosEnTablero.includes(id))
    return fallo("Los héroes todavía no lo han encontrado: ese monstruo no está en el tablero.");
  if (m.dormido) return fallo("Ese monstruo está dormido.");
  if (m.pierdeTurno) return fallo("Ese monstruo pierde este turno.");

  const mov = movimientoDe(m);
  return terminar(
    {
      ...e,
      turno: {
        ...e.turno,
        monstruoActivo: id,
        movimientoTotal: mov,
        movimientoRestante: mov,
        haMovido: false,
        haActuado: false,
        movimientoCerrado: false,
      },
    },
    [{ tipo: "monstruoActiva", monstruo: id }],
  );
}

function mover(e: EstadoPartida, destino: Celda): Resultado {
  const f = figuraActiva(e);
  if (!f) return fallo("No hay ninguna figura activa.");
  if (esHeroe(f) && f.cuerpo <= 0) return fallo(`${f.nombre} ha caído: no puede moverse.`);
  if (e.turno.movimientoTotal === null) return fallo("Antes hay que tirar el movimiento.");
  if (e.turno.movimientoCerrado) return fallo("Ya has movido y actuado: el movimiento está cerrado.");
  // Regla de la casa, firmada por Juan Luis en `autorizaciones.md` (2026-09-10,
  // T76): un personaje —héroe o monstruo— solo se mueve una vez por turno, y
  // abrir una puerta remata el movimiento. No es el reglamento: la p. 12 deja
  // abrir una puerta «while you are moving» y seguir andando (ver `abrirPuerta`
  // y T75); él la lee como que el movimiento se acaba ahí. Va antes que «no te
  // queda movimiento» porque las casillas sobrantes se pierden al moverse, y el
  // motivo tiene que decir por qué.
  if (e.turno.haMovido) return fallo("Ya te has movido este turno: un personaje solo se mueve una vez.");
  if (e.turno.movimientoRestante <= 0) return fallo("No te queda movimiento.");
  if (!celdaLibre(e, destino, f.id)) return fallo("Esa casilla está ocupada o bloqueada.");

  const ruta = rutaHasta(e, f, destino, e.turno.movimientoRestante);
  if (!ruta) return fallo("No se puede llegar ahí con el movimiento que te queda.");

  let estado = e;
  const eventos: Evento[] = [];
  let recorrido: Celda[] = [];
  let turnoAcabado = false;
  const desde = f.celda;

  for (const [i, paso] of ruta.entries()) {
    const actual = figuraPorId(estado, f.id)!;
    estado = conFigura(estado, { ...actual, celda: paso } as Figura);
    recorrido.push(paso);

    // Dos excepciones, cada una por su motivo: las trampas las coloca Zargon,
    // que sabe dónde están, así que sus monstruos no las disparan (reglamento
    // p. 17: «Monsters do not spring hidden traps»; y por un foso abierto
    // «always successfully jump over», p. 19); y quien vuela no pisa el suelo,
    // así que el foso no la traga —la lanza sale de la pared y el bloque cae
    // del techo, y esas dos alcanzan igual a quien vuela—.
    // Y una tercera, que es una simplificación y conviene saberlo: si en la
    // casilla de la trampa hay otra figura —un compañero caído en el foso,
    // sobre todo—, el héroe pasa por encima del compañero, no del agujero, y
    // ni tira ni cae. El reglamento (p. 12) sí deja compartir casilla «in a
    // pit trap», pero el motor no admite dos figuras en una desde T2
    // (`celdaLibre` y la invariante del juego al azar), y abrir esa puerta es
    // otra tarea.
    const trampa = trampaEn(estado, paso);
    const ocupada = [...estado.heroes, ...estado.monstruos].some(
      (x) => x.id !== f.id && x.cuerpo > 0 && mismaCelda(x.celda, paso),
    );
    const laAfecta = trampa && esHeroe(f) && !ocupada && !(trampa.tipo === "foso" && vuela(f));
    if (trampa && laAfecta) {
      // Una trampa que nadie ha encontrado salta sin más («you automatically
      // spring the trap», p. 17). Una encontrada —o un foso ya abierto— se
      // salta si el camino sigue más allá: 1 dado de combate, cualquier cosa
      // menos calavera, y el salto cuesta las dos casillas que ya cuesta la
      // ruta (p. 19). Si es el destino, el héroe se mete a propósito y la
      // trampa salta igual (pp. 17-18); en el foso abierto, se cae («you must
      // voluntarily fall into the pit (suffering damage)», p. 19).
      const esElDestino = i === ruta.length - 1;
      let calavera = false;
      let salta = !trampa.descubierta || esElDestino;
      if (!salta) {
        const [cara, rng] = tirarDadoCombate(estado.rng);
        estado = { ...estado, rng };
        calavera = cara === "calavera";
        salta = calavera;
        eventos.push({
          tipo: "saltoDeTrampa",
          trampa: trampa.id,
          tipoTrampa: trampa.tipo,
          figura: f.id,
          dado: cara,
          logrado: !calavera,
        });
      }
      if (!salta) continue;
      const [tras, ev, efecto] = dispararTrampa(estado, trampa, figuraPorId(estado, f.id)!, calavera);
      estado = tras;
      eventos.push(...ev);

      if (efecto.retrocede) {
        // La casilla acaba de quedar cegada: hay que salir de ella. Y el camino
        // de vuelta puede estar ocupado, porque un héroe pasa por encima de sus
        // compañeros y el hada por encima de cualquiera: se desanda hasta la
        // primera casilla donde de verdad quepa. La de salida siempre vale, que
        // es de la figura y nadie ha podido metersele dentro.
        recorrido.pop();
        while (recorrido.length > 0 && !celdaLibre(estado, recorrido[recorrido.length - 1]!, f.id))
          recorrido.pop();
        const atras = recorrido[recorrido.length - 1] ?? desde;
        estado = conFigura(estado, { ...figuraPorId(estado, f.id)!, celda: atras } as Figura);
      }
      // Un salto fallido acaba el turno sea cual sea la trampa («You are then
      // put on the trap square. This ends your turn», p. 19).
      if (efecto.terminaTurno || calavera) turnoAcabado = true;
      if (efecto.corta || figuraPorId(estado, f.id)!.cuerpo === 0) break;
    }

    // La emboscada (T50) salta en la primera casilla que el héroe pisa dentro
    // de la sala del enterrado, y corta el movimiento ahí como lo corta un
    // bloque: el monstruo emerge pegado a él y le muerde. El turno sigue y
    // conserva la acción, que es lo que permite devolver el golpe. Lo que le
    // quedaba de movimiento se pierde, como tras cualquier `mover` (regla de
    // la casa de T76, abajo): ya no puede salir corriendo en el mismo turno.
    if (esHeroe(f)) {
      const sala = salaEn(paso.x, paso.y);
      if (sala !== null && emboscadosEn(estado, sala).length > 0) {
        const [tras, ev] = emerger(estado, sala, f.id);
        estado = tras;
        eventos.push(...ev);
        break;
      }
    }
  }

  // Las cargas que se gastan moviéndose —velo de niebla y atravesar la roca—
  // se consumen aquí: valen para UN movimiento, no para el turno entero.
  if (recorrido.length > 0) {
    const quien = figuraPorId(estado, f.id)!;
    estado = conFigura(estado, {
      ...quien,
      efectos: quien.efectos.filter(
        (x) => x.clase !== "atravesarMuros" && x.clase !== "atravesarFiguras",
      ),
    } as Figura);
  }

  eventos.unshift({
    tipo: "movimiento",
    actor: f.id,
    desde,
    hasta: recorrido[recorrido.length - 1] ?? desde,
    ruta: recorrido,
  });

  // Normalmente una sala se revela al abrir su puerta, pero atravesando la roca
  // se puede entrar sin puerta ninguna. Si un héroe acaba dentro de una sala a
  // oscuras, la sala se enciende: nadie se queda de pie en un sitio que la
  // partida sigue considerando desconocido.
  const donde = figuraPorId(estado, f.id)!.celda;
  const salaFinal = salaEn(donde.x, donde.y);
  if (esHeroe(f) && salaFinal !== null && !estado.salasReveladas.includes(salaFinal)) {
    const [tras, ev] = revelarSala(estado, salaFinal);
    estado = tras;
    eventos.push(...ev);
  }

  // Caer al foso o llevarse la lanza acaba el turno («This ends your turn»,
  // pp. 17-18): ni un paso más ni acción. Se cierra como si ya hubiera actuado;
  // el turno sigue siendo suyo hasta que lo termine, como cuando ataca.
  // Y el movimiento que sobra se pierde siempre (regla de la casa de T76, ver la
  // guarda de arriba): así la pantalla enseña «0 de N» y no ofrece casillas.
  estado = {
    ...estado,
    turno: {
      ...estado.turno,
      movimientoRestante: 0,
      haMovido: true,
      ...(turnoAcabado ? { haActuado: true, movimientoCerrado: true } : {}),
    },
  };
  return terminar(estado, eventos);
}

// ------------------------------------------------------------ puertas

/**
 * Abrir una puerta es GRATIS en HeroQuest: no gasta movimiento ni consume la
 * acción del turno. Se abre al pasar por delante y se sigue andando.
 *
 * Por eso, y a propósito, no toca el estado del turno: ni `haActuado` ni
 * `movimientoCerrado`. Reglamento p. 12: «Opening a door is also not one of
 * the six actions»; se abre «while you are moving». Lo único que parte el
 * movimiento en dos es una acción (p. 11: «you may not move part way, perform
 * an action, and then finish your movement»), y eso lo hace `cerrarAccion`.
 * Mover, abrir y seguir andando —hacia dentro o hacia otro lado— es un solo
 * movimiento con una puerta en medio, acotado por `movimientoRestante`. Si
 * esto cerrara el movimiento, un héroe que llegara andando hasta una puerta
 * cerrada no podría cruzarla nunca en el mismo turno (T75).
 *
 * Y sin embargo eso es exactamente lo que pasa desde T76, por regla de la casa
 * firmada en `autorizaciones.md`: un personaje solo se mueve una vez por turno,
 * así que quien llega andando a una puerta la abre, mira, y entra al turno
 * siguiente; para entrar el mismo turno hay que empezar pegado a ella y abrirla
 * antes de moverse. La guarda está en `mover()`, sobre `haMovido`; esta función
 * sigue sin tocar el turno, porque abrir sigue siendo gratis.
 */
function abrirPuerta(e: EstadoPartida, idPuerta: string): Resultado {
  const f = figuraActiva(e);
  if (!f) return fallo("No hay ninguna figura activa.");
  if (esHeroe(f) && f.cuerpo <= 0) return fallo(`${f.nombre} ha caído: no puede abrir puertas.`);
  const puerta = e.puertas.find((p) => p.id === idPuerta);
  if (!puerta) return fallo("No existe esa puerta.");
  if (puerta.abierta) return fallo("Esa puerta ya está abierta.");
  if (puerta.secreta && !puerta.descubierta) return fallo("Ahí no se ve ninguna puerta.");

  const pegado = celdasQueAbren(puerta).some((c) => mismaCelda(c, f.celda));
  if (!pegado) return fallo("Tienes que estar junto a la puerta para abrirla.");

  let estado: EstadoPartida = {
    ...e,
    puertas: e.puertas.map((p) => (p.id === idPuerta ? { ...p, abierta: true } : p)),
  };
  const eventos: Evento[] = [{ tipo: "puertaAbierta", puerta: idPuerta }];

  for (const sala of salasDeLaPuerta(puerta)) {
    const [tras, ev] = revelarSala(estado, sala);
    estado = tras;
    eventos.push(...ev);
  }
  return terminar(estado, eventos);
}

// ------------------------------------------------------------ ataque

function atacar(
  e: EstadoPartida,
  idObjetivo: IdFigura,
  dadosAtaque?: readonly import("./dice").CaraCombate[],
  dadosDefensa?: readonly import("./dice").CaraCombate[],
): Resultado {
  const atacante = figuraActiva(e);
  if (!atacante) return fallo("No hay ninguna figura activa.");
  if (esHeroe(atacante) && atacante.cuerpo <= 0)
    return fallo(`${atacante.nombre} ha caído: no puede atacar.`);
  if (e.turno.haActuado) return fallo("Ya has actuado este turno.");

  const objetivo = figuraPorId(e, idObjetivo);
  if (!objetivo) return fallo("No existe ese objetivo.");
  if (objetivo.cuerpo <= 0) return fallo("Ese objetivo ya está derrotado.");
  if (objetivo.tipo === atacante.tipo) return fallo("No se ataca a los de tu propio bando.");

  // Pegado se pelea cuerpo a cuerpo y de lejos se dispara. Llevar ballesta no
  // impide apuñalar a quien tienes encima: cambia el arma, no la posibilidad.
  const modo = modoDeAtaqueContra(e, atacante, objetivo);
  if (modo === null) {
    return armaADistanciaDe(atacante)
      ? fallo("Ni lo tienes al lado ni lo ves para dispararle.")
      : fallo("Tienes que estar adyacente para atacar cuerpo a cuerpo.");
  }

  const [res, rng] = resolverAtaque(e, atacante, objetivo, dadosAtaque, dadosDefensa, modo);
  let estado: EstadoPartida = { ...e, rng };
  const eventos: Evento[] = [
    {
      tipo: "ataque",
      atacante: atacante.id,
      objetivo: idObjetivo,
      dadosAtaque: res.dadosAtaque,
      calaveras: res.calaveras,
      dadosDefensa: res.dadosDefensa,
      escudos: res.escudos,
      dano: res.dano,
      ...marcaDormido(objetivo),
    },
  ];

  const [tras, ev] = aplicarDano(estado, figuraPorId(estado, idObjetivo)!, res.dano);
  estado = tras;
  eventos.push(...ev);

  // La telaraña (T50). **Regla, tal como se lee en la mesa:** cuando la araña
  // gigante hiere a un héroe, lo deja enredado: al empezar cada turno tira un
  // dado de combate y solo si no sale calavera rompe la tela; mientras siga
  // enredado no se mueve, pero puede actuar. Prende con la herida, no con el
  // ataque: un mordisco que no pasa la defensa no enreda a nadie, y al que ya
  // está enredado no se le apunta dos veces. Fuente: Juan Luis («araña
  // gigante», 2026-09-06), pendiente de firma en `autorizaciones.md`.
  if (!esHeroe(atacante) && poderDe(atacante.especie) === "telarana" && esHeroe(objetivo) && res.dano > 0) {
    const victima = figuraPorId(estado, idObjetivo)!;
    if (victima.cuerpo > 0 && !victima.efectos.some((x) => x.clase === "enredado")) {
      estado = conFigura(estado, {
        ...victima,
        efectos: [...victima.efectos, { clase: "enredado", duracion: "mision" }],
      } as Figura);
      eventos.push({ tipo: "enredado", figura: victima.id, por: atacante.id });
    }
  }

  // Los bonus de "siguiente ataque" se consumen al atacar.
  const yaAtacado = figuraPorId(estado, atacante.id)!;
  estado = conFigura(estado, {
    ...yaAtacado,
    efectos: yaAtacado.efectos.filter((x) => x.duracion !== "siguienteAtaque"),
  } as Figura);

  estado = { ...estado, turno: cerrarAccion(estado.turno) };
  return terminar(estado, eventos);
}

/** Marca la acción como gastada y cierra el movimiento si ya se había movido. */
const cerrarAccion = (t: EstadoPartida["turno"]) => ({
  ...t,
  haActuado: true,
  movimientoCerrado: t.haMovido,
});

// ------------------------------------------------------------ poderes (T50)

/**
 * Lo que pierde el héroe que no resiste un maleficio. Dos y no uno porque un
 * punto se pierde entre el cuerpo 7 u 8 de los que más lo sufren, y porque
 * quien lo lanza tiene uno o dos de cuerpo y cae al primer golpe: es un
 * disparo caro para Zargon, no un goteo.
 */
export const DANO_DEL_MALEFICIO = 2;

/**
 * ¿Puede este monstruo maldecir a este héroe ahora mismo? Tener el poder,
 * que el héroe siga en pie y verlo: el maleficio va por la vista, como un
 * hechizo, no por la adyacencia. Vive aquí y la importa `selectors.ts` para
 * que la pantalla y el motor contesten lo mismo, igual que `yaRegistro`.
 */
export const puedeMaldecir = (e: EstadoPartida, monstruo: Figura, heroe: Figura): boolean =>
  !esHeroe(monstruo) &&
  poderDe(monstruo.especie) === "maleficio" &&
  esHeroe(heroe) &&
  heroe.cuerpo > 0 &&
  puedeVer(e, monstruo.celda, heroe.celda);

/**
 * El maleficio (T50). **Regla, tal como se lee en la mesa:** en vez de atacar,
 * el brujo, la bruja o el hechicero del Caos pueden maldecir a un héroe que
 * vean; el héroe tira un dado rojo y, si saca su mente o menos, lo resiste; si
 * no, pierde 2 puntos de cuerpo.
 *
 * La mente decide y no la defensa a propósito: es el único sitio del juego
 * donde la mente de un héroe sirve para algo que no sea el Sueño del mago, y
 * deja al bárbaro (mente 2) como el blanco natural y al mago (mente 6) fuera
 * de su alcance, que es lo que se espera de un duelo de voluntades. La
 * aplicación tira el dado, como todos los demás (T36).
 *
 * Fuente: Juan Luis («brujo, bruja... Dale a la imaginación», 2026-09-06); el
 * reglamento no trae hechizos de monstruo. Pendiente de su firma en
 * `autorizaciones.md`. Lo que **no** hace, y es una decisión y no un olvido:
 * dormir a un héroe ni quitarle el turno. La ficha lo dejaba a su palabra
 * —«quitarle el turno a un niño no es lo mismo que a un goblin»— y esa
 * pregunta sigue abierta en `autorizaciones.md` (la Tempestad sobre un héroe).
 */
function poderDeMonstruo(e: EstadoPartida, idObjetivo: IdFigura): Resultado {
  if (!esTurnoDeZargon(e)) return fallo("Los poderes son de los monstruos, en el turno de Zargon.");
  const m = figuraActiva(e);
  if (!m || esHeroe(m)) return fallo("No hay ningún monstruo activo.");
  const poder = poderDe(m.especie);
  if (poder === undefined) return fallo(`${MONSTRUOS[m.especie].nombre} no tiene ningún poder.`);
  if (poder !== "maleficio") return fallo("Ese poder no se lanza: se dispara solo.");
  if (e.turno.haActuado) return fallo("Ya ha actuado este turno.");

  const h = figuraPorId(e, idObjetivo);
  if (!h || !esHeroe(h)) return fallo("El maleficio solo se lanza sobre un héroe.");
  if (h.cuerpo <= 0) return fallo("Ese héroe ya ha caído.");
  if (!puedeVer(e, m.celda, h.celda)) return fallo("No ve al héroe: el maleficio necesita línea de visión.");

  const [dado, rng] = tirarD6(e.rng);
  const dano = dado <= h.mente ? 0 : DANO_DEL_MALEFICIO;
  let estado: EstadoPartida = { ...e, rng };
  const eventos: Evento[] = [{ tipo: "maleficio", actor: m.id, objetivo: h.id, dado, mente: h.mente, dano }];
  const [tras, ev] = aplicarDano(estado, figuraPorId(estado, h.id)!, dano);
  estado = { ...tras, turno: cerrarAccion(tras.turno) };
  return terminar(estado, [...eventos, ...ev]);
}

// ------------------------------------------------------------ búsquedas

/**
 * ¿Ha registrado ya este héroe esta sala?
 *
 * Vive aquí y la importa `selectors.ts` en vez de escribirla dos veces: es la
 * misma pregunta que hacen la guarda de `buscarTesoro` y el botón de la
 * pantalla, y cuando una condición está copiada en dos sitios acaban
 * discrepando. Ya pasó con el filtro de monstruos activables.
 */
export const yaRegistro = (e: EstadoPartida, heroe: IdFigura, sala: IdSala): boolean =>
  e.buscadoTesoro.some((r) => r.heroe === heroe && r.sala === sala);

/**
 * ¿Hay en esta sala un tesoro de misión que se pueda encontrar ahora mismo?
 *
 * Reglamento p. 14: el tesoro de misión lo encuentra quien registra la sala,
 * en vez de robar carta. Aquí además puede tener custodio, y hasta que caiga
 * la sala se registra como cualquier otra. Decisión de T53: esa búsqueda
 * anterior **no gasta el pergamino**; el héroe que registró la sala con el
 * custodio vivo puede volver a registrarla cuando haya caído, y es la única
 * excepción a «cada héroe registra una sala una vez» (T6). Sin ella, un grupo
 * de un solo héroe que hubiera buscado antes de tiempo no podría terminar.
 *
 * Vive aquí y la importa `selectors.ts`, igual que `yaRegistro`: la pantalla
 * y el motor tienen que responder lo mismo.
 */
export const objetoDeMisionAlAlcance = (e: EstadoPartida, sala: IdSala): boolean => {
  const obj = e.mision.objetivo;
  if (obj.clase !== "recuperar" || obj.sala !== sala || e.objetoRecuperado) return false;
  if (!obj.custodio) return true;
  const custodio = figuraPorId(e, obj.custodio);
  return !custodio || custodio.cuerpo === 0;
};

function buscarTesoro(e: EstadoPartida): Resultado {
  const f = figuraActiva(e);
  if (!f || !esHeroe(f)) return fallo("Solo los héroes buscan tesoros.");
  if (f.cuerpo <= 0) return fallo(`${f.nombre} ha caído: no puede buscar tesoros.`);
  if (e.turno.haActuado) return fallo("Ya has actuado este turno.");

  const sala = salaEn(f.celda.x, f.celda.y);
  if (sala === null) return fallo("Solo se busca tesoro dentro de una sala.");
  const hayObjeto = objetoDeMisionAlAlcance(e, sala);
  // Reglamento p. 14: la sala la registran los cuatro héroes, pero cada uno una
  // sola vez. Antes bastaba con que la hubiera registrado cualquiera. La
  // excepción del tesoro de misión está explicada en `objetoDeMisionAlAlcance`.
  if (!hayObjeto && yaRegistro(e, f.id, sala)) return fallo("Ya has registrado esta sala.");

  const monstruosALaVista = vivos(e.monstruos).some((m) => puedeVer(e, f.celda, m.celda));
  if (monstruosALaVista) return fallo("No se puede registrar la sala con monstruos a la vista.");

  const obj = e.mision.objetivo;
  if (hayObjeto && obj.clase === "recuperar") {
    // El tesoro de misión se encuentra en vez de robar carta (p. 14), y con él
    // la misión termina: lo decide `comprobarDesenlace` al ver `objetoRecuperado`.
    const estado: EstadoPartida = {
      ...e,
      objetoRecuperado: f.id,
      buscadoTesoro: yaRegistro(e, f.id, sala) ? e.buscadoTesoro : [...e.buscadoTesoro, { heroe: f.id, sala }],
      turno: cerrarAccion(e.turno),
    };
    return terminar(estado, [{ tipo: "objetoDeMision", actor: f.id, objeto: obj.objeto }]);
  }

  // Se roba la primera carta del mazo. Si se acaba, se rehace con la baraja
  // entera: en una partida larga es preferible a quedarse sin tesoros.
  const mazo = e.mazoTesoros.length > 0 ? e.mazoTesoros : MAZO_COMPLETO.map((c) => c.id);
  const idCarta = mazo[0]!;
  const carta = BARAJA_TESOROS.find((c) => c.id === idCarta);

  let estado: EstadoPartida = {
    ...e,
    mazoTesoros: mazo.slice(1),
    buscadoTesoro: [...e.buscadoTesoro, { heroe: f.id, sala }],
    turno: cerrarAccion(e.turno),
  };
  if (!carta) return terminar(estado, [{ tipo: "busquedaSinHallazgo", actor: f.id, que: "tesoro" }]);

  const eventos: Evento[] = [
    { tipo: "cartaDeTesoro", actor: f.id, carta: carta.id, nombre: carta.nombre, texto: carta.texto },
  ];

  switch (carta.efecto.clase) {
    case "oro": {
      const heroe = figuraPorId(estado, f.id) as Heroe;
      estado = conFigura(estado, { ...heroe, oro: heroe.oro + carta.efecto.cantidad });
      eventos.push({ tipo: "tesoroEncontrado", actor: f.id, oro: carta.efecto.cantidad });
      break;
    }
    case "curacion":
    case "bonusAtaque": {
      // Las pociones no se beben al encontrarlas: van a la mochila, para
      // bebérselas cuando hagan falta o dárselas a quien las necesite
      // (reglamento p. 16: «you may drink a potion at any time» y «You may
      // give one of your potions to a fellow hero»; firma de Juan Luis del
      // 2026-09-06: la poción cura al portador o a otro héroe). Antes se
      // aplicaban en el acto y una curación al héroe entero se perdía.
      const h = figuraPorId(estado, f.id) as Heroe;
      estado = conFigura(estado, { ...h, mochila: [...h.mochila, carta.id] });
      eventos.push({ tipo: "objetoGuardado", actor: f.id, carta: carta.id, nombre: carta.nombre });
      break;
    }
    case "equipo": {
      const [tras, puesto] = equiparOGuardar(estado, figuraPorId(estado, f.id) as Heroe, carta);
      estado = tras;
      eventos.push({ tipo: "equipoEncontrado", actor: f.id, equipo: carta.efecto.id, puesto });
      break;
    }
    case "peligro": {
      const [tras, ev] = aplicarDano(estado, figuraPorId(estado, f.id)!, carta.efecto.dano);
      estado = tras;
      eventos.push(...ev);
      break;
    }
    case "monstruoErrante": {
      const hueco = vecinasDelTablero(f.celda).find(
        (c) => pasoAbierto(estado, f.celda, c) && celdaLibre(estado, c),
      );
      if (hueco) {
        const plantilla = MONSTRUOS[carta.efecto.especie];
        const id = `errante${estado.monstruos.length + 1}`;
        // El nombre sale de la reserva que dejó `crearPartida`, no de un sorteo
        // aquí: sortearlo obligaría a consumir el generador del estado al robar
        // una carta, y eso movería todas las tiradas siguientes de la partida.
        // Si la reserva se agotara —hoy no puede: el mazo trae cuatro cartas de
        // errante y la reserva son cuatro por especie— se queda con el nombre de
        // la especie, que es lo que se decía antes de T42.
        const reserva = estado.nombresLibres[carta.efecto.especie] ?? [];
        const nombre = reserva[0] ?? plantilla.nombre;
        estado = {
          ...estado,
          nombresLibres: { ...estado.nombresLibres, [carta.efecto.especie]: reserva.slice(1) },
          monstruos: [
            ...estado.monstruos,
            {
              tipo: "monstruo", id, especie: carta.efecto.especie, nombre, celda: hueco,
              cuerpo: plantilla.cuerpo, cuerpoMax: plantilla.cuerpo,
              efectos: [], dormido: false, pierdeTurno: false,
            },
          ],
          // Nace puesto sobre el tablero: lo acaban de sacar de la carta y lo
          // ponen al lado del héroe que la ha robado, a la vista de todos. Sin
          // esta línea dependería de que el acumulador lo pillara, y un errante
          // que aparece en un rincón ciego no actuaría jamás.
          monstruosEnTablero: [...estado.monstruosEnTablero, id],
        };
        eventos.push({ tipo: "monstruoErrante", monstruo: id, celda: hueco });
      }
      break;
    }
  }
  return terminar(estado, eventos);
}

function buscarTrampas(e: EstadoPartida): Resultado {
  const f = figuraActiva(e);
  if (!f || !esHeroe(f)) return fallo("Solo los héroes buscan trampas.");
  if (f.cuerpo <= 0) return fallo(`${f.nombre} ha caído: no puede buscar trampas.`);
  if (e.turno.haActuado) return fallo("Ya has actuado este turno.");
  // Reglamento p. 16: «As a hero, you can only search for traps if there are no
  // monsters visible to you», y la misma frase para los pasadizos. La condición
  // es idéntica a la de `puedeBuscarTesoro`, y el selector `puedeBuscarTrampas`
  // tiene que responder lo mismo que esto: si la pantalla pinta el botón y el
  // motor lo rechaza, en la mesa es un clic perdido y una discusión.
  if (vivos(e.monstruos).some((m) => puedeVer(e, f.celda, m.celda)))
    return fallo("No se busca con un monstruo a la vista.");

  const sala = salaEn(f.celda.x, f.celda.y);
  const eventos: Evento[] = [];

  // En una sala se registra la sala entera; en pasillo, lo que se alcance a ver.
  const enZona = (c: Celda) =>
    sala !== null ? salaEn(c.x, c.y) === sala : salaEn(c.x, c.y) === null && puedeVer(e, f.celda, c);

  const trampas = e.trampas.map((t) =>
    !t.descubierta && !t.gastada && enZona(t.celda) ? { ...t, descubierta: true } : t,
  );
  for (const t of trampas)
    if (t.descubierta && !e.trampas.find((x) => x.id === t.id)!.descubierta)
      eventos.push({ tipo: "trampaDescubierta", trampa: t.id, tipoTrampa: t.tipo, celda: t.celda });

  const puertas = e.puertas.map((p) => {
    if (!p.secreta || p.descubierta) return p;
    const cerca = enZona(p.a) || enZona(p.b);
    if (!cerca) return p;
    eventos.push({ tipo: "puertaSecretaDescubierta", puerta: p.id });
    return { ...p, descubierta: true };
  });

  if (eventos.length === 0) eventos.push({ tipo: "busquedaSinHallazgo", actor: f.id, que: "trampas" });

  const estado: EstadoPartida = {
    ...e,
    trampas,
    puertas,
    buscadoTrampas: sala !== null ? [...new Set([...e.buscadoTrampas, sala])] : e.buscadoTrampas,
    turno: cerrarAccion(e.turno),
  };
  return terminar(estado, eventos);
}

// ------------------------------------------------------------ la mochila (T54)

/** La lista sin una copia de `x`: la mochila puede llevar dos pociones iguales. */
function quitarUna<T>(xs: readonly T[], x: T): T[] {
  const i = xs.indexOf(x);
  return i < 0 ? [...xs] : [...xs.slice(0, i), ...xs.slice(i + 1)];
}

/**
 * Un héroe recibe una carta de equipo, del tesoro o de un compañero: se la
 * pone si su clase puede llevarla (`puedeLlevar`, T7) y no lleva ya una igual;
 * si no, a la mochila, para dársela a quien sí pueda. Devuelve si se la puso.
 */
function equiparOGuardar(e: EstadoPartida, h: Heroe, carta: CartaTesoro): [EstadoPartida, boolean] {
  if (carta.efecto.clase !== "equipo") return [conFigura(e, { ...h, mochila: [...h.mochila, carta.id] }), false];
  const pieza = carta.efecto.id;
  if (puedeLlevar(h.clase, pieza) && !h.equipo.includes(pieza)) {
    return [conFigura(e, { ...h, equipo: [...h.equipo, pieza] }), true];
  }
  return [conFigura(e, { ...h, mochila: [...h.mochila, carta.id] }), false];
}

/**
 * Beber una poción, o dársela a beber a otro héroe.
 *
 * Reglamento p. 16: «As a hero, you may drink a potion at any time» — por eso
 * no mira de quién es el turno ni gasta la acción, y `quien` viene en la
 * acción en vez de salir de la figura activa. Lo que el reglamento contempla
 * y esto no: beberla «before you die» con el cuerpo ya a 0; aquí un héroe
 * caído no bebe. La poción sobre otro héroe es la firma de Juan Luis del
 * 2026-09-06 («que le restituya a él o a otro héroe los puntos de vida»).
 * Una curación a quien está entero se rechaza sin gastar la carta: es lo que
 * hace que la poción se guarde para cuando haga falta.
 */
function usarPocion(e: EstadoPartida, quien: IdFigura, idCarta: string, idObjetivo?: IdFigura): Resultado {
  const h = figuraPorId(e, quien);
  if (!h || !esHeroe(h)) return fallo("Solo los héroes beben pociones.");
  if (h.cuerpo === 0) return fallo("Un héroe caído no puede beber nada.");
  if (!h.mochila.includes(idCarta)) return fallo("No lleva esa poción en la mochila.");
  const carta = cartaDeTesoro(idCarta);
  if (!carta || !esPocion(carta)) return fallo("Eso no es una poción.");
  const objetivo = figuraPorId(e, idObjetivo ?? quien);
  if (!objetivo || !esHeroe(objetivo) || objetivo.cuerpo === 0)
    return fallo("La poción solo sirve para un héroe en pie.");

  let estado = conFigura(e, { ...h, mochila: quitarUna(h.mochila, idCarta) });
  const eventos: Evento[] = [
    { tipo: "pocionUsada", actor: quien, objetivo: objetivo.id, carta: carta.id, nombre: carta.nombre },
  ];
  const o = figuraPorId(estado, objetivo.id)!;
  if (carta.efecto.clase === "curacion") {
    const puntos = Math.min(carta.efecto.cuerpo, o.cuerpoMax - o.cuerpo);
    if (puntos <= 0) return fallo(`${o.nombre} ya está entero: la poción no se gasta.`);
    estado = conFigura(estado, { ...o, cuerpo: o.cuerpo + puntos } as Figura);
    eventos.push({ tipo: "curacion", figura: o.id, puntos });
  } else if (carta.efecto.clase === "bonusAtaque") {
    estado = conFigura(estado, {
      ...o,
      efectos: [...o.efectos, { clase: "bonusAtaque", dados: carta.efecto.dados, duracion: "siguienteAtaque" }],
    } as Figura);
  }
  return terminar(estado, eventos);
}

/**
 * Dar una carta de la mochila a otro héroe.
 *
 * Reglamento p. 16: «You may give one of your potions to a fellow hero, but
 * you may do so only on your turn», y lo mismo para los objetos especiales
 * («On their turn, any hero who has artifacts may give them to other
 * heroes»). No pide estar al lado ni dice que gaste la acción, y aquí
 * tampoco: en una mesa con niños, lo sencillo. El equipo que recibe el otro
 * se lo pone si puede (`equiparOGuardar`).
 */
function darObjeto(e: EstadoPartida, idCarta: string, idA: IdFigura): Resultado {
  const f = figuraActiva(e);
  if (!f || !esHeroe(f)) return fallo("Solo un héroe, en su turno, puede dar sus cosas.");
  if (f.cuerpo <= 0) return fallo(`${f.nombre} ha caído: no puede dar nada.`);
  if (!f.mochila.includes(idCarta)) return fallo("No lleva eso en la mochila.");
  const a = figuraPorId(e, idA);
  if (!a || !esHeroe(a) || a.id === f.id || a.cuerpo === 0)
    return fallo("Solo se le puede dar a otro héroe en pie.");
  const carta = cartaDeTesoro(idCarta);
  if (!carta) return fallo("Esa carta no existe.");

  let estado = conFigura(e, { ...f, mochila: quitarUna(f.mochila, idCarta) });
  const [tras, puesto] = equiparOGuardar(estado, figuraPorId(estado, a.id) as Heroe, carta);
  estado = tras;
  return terminar(estado, [
    { tipo: "objetoDado", de: f.id, a: a.id, carta: carta.id, nombre: carta.nombre, puesto },
  ]);
}

function desarmarTrampa(e: EstadoPartida, idTrampa: string): Resultado {
  const f = figuraActiva(e);
  if (!f || !esHeroe(f)) return fallo("Solo los héroes desarman trampas.");
  if (f.cuerpo <= 0) return fallo(`${f.nombre} ha caído: no puede desarmar trampas.`);
  if (e.turno.haActuado) return fallo("Ya has actuado este turno.");

  const t = e.trampas.find((x) => x.id === idTrampa);
  if (!t) return fallo("No existe esa trampa.");
  // Un foso disparado no es una trampa gastada: es un agujero en el suelo que
  // se queda ahí toda la misión. Reglamento p. 17: «Once a pit trap is sprung
  // and a pit tile placed on the board, the trap cannot be disarmed and
  // removed». Va antes que la comprobación de `gastada` para que el motivo diga
  // la verdad: no es que llegues tarde, es que no hay nada que desarmar.
  if (fosoAbierto(t)) return fallo("Un foso abierto no se desarma: el agujero se queda.");
  if (t.desarmada) return fallo("Esa trampa ya está desarmada.");
  if (t.gastada) return fallo("Esa trampa ya está gastada.");
  if (!t.descubierta) return fallo("Primero hay que encontrarla.");

  // Reglamento p. 19: hay que moverse a la propia casilla de la trampa. Esta
  // acción no mueve a la figura (como `abrirPuerta`), y `mover()` hace saltar
  // cualquier trampa descubierta que sea el destino, así que exigir estar
  // encima dejaría la acción inservible: se acepta la adyacente ortogonal en
  // su lugar (regla de la casa, pendiente de firma; ver `trampasDesarmables`
  // en `selectors.ts`).
  const alcance = mismaCelda(t.celda, f.celda) || vecinasDelTablero(t.celda).some((c) => mismaCelda(c, f.celda));
  if (!alcance) return fallo("Tienes que estar junto a la trampa para desarmarla.");

  const tieneHerramientas = f.equipo.includes("herramientas");
  if (!tieneHerramientas) return fallo("Hacen falta herramientas para desarmar.");

  let estado: EstadoPartida = { ...e, turno: cerrarAccion(e.turno) };
  const eventos: Evento[] = [];

  if (HEROES[f.clase].desarmaTrampasSinRiesgo) {
    estado = { ...estado, trampas: estado.trampas.map((x) => (x.id === t.id ? { ...x, gastada: true, desarmada: true } : x)) };
    eventos.push({ tipo: "trampaDesarmada", trampa: t.id });
    return terminar(estado, eventos);
  }

  // Los demás tiran 1 dado de combate: con escudo, blanco o negro, la trampa
  // queda desarmada; con calavera les salta encima. Reglamento p. 19: «If you
  // roll a skull, you have sprung the trap, suffering body damage. If you roll
  // either a black or white shield, the trap is disarmed». Y esa calavera ya
  // es la de la lanza: no se tira otra vez.
  const [cara, rng] = tirarDadoCombate(estado.rng);
  estado = { ...estado, rng };
  if (cara !== "calavera") {
    estado = { ...estado, trampas: estado.trampas.map((x) => (x.id === t.id ? { ...x, gastada: true, desarmada: true } : x)) };
    eventos.push({ tipo: "trampaDesarmada", trampa: t.id });
  } else {
    const [tras, ev] = dispararTrampa(estado, t, figuraPorId(estado, f.id)!, true);
    estado = tras;
    eventos.push(...ev);
  }
  return terminar(estado, eventos);
}

// ------------------------------------------------------------ hechizos

function lanzarHechizo(
  e: EstadoPartida,
  idHechizo: import("../data/spells").IdHechizo,
  idObjetivo?: IdFigura,
  dados?: readonly import("./dice").CaraCombate[],
): Resultado {
  const f = figuraActiva(e);
  if (!f || !esHeroe(f)) return fallo("Solo los héroes lanzan hechizos.");
  if (f.cuerpo <= 0) return fallo(`${f.nombre} ha caído: no puede lanzar hechizos.`);
  if (e.turno.haActuado) return fallo("Ya has actuado este turno.");
  if (!f.hechizos.includes(idHechizo)) return fallo("No tienes ese hechizo disponible.");

  const hechizo = HECHIZOS[idHechizo];
  const objetivo = idObjetivo ? figuraPorId(e, idObjetivo) : f;
  if (!objetivo) return fallo("No existe ese objetivo.");
  if (hechizo.requiereVision && !puedeVer(e, f.celda, objetivo.celda))
    return fallo("No tienes línea de visión hasta el objetivo.");

  // Los hechizos se gastan al lanzarlos: una vez por misión, no por mente.
  let estado = conFigura(e, {
    ...f,
    hechizos: f.hechizos.filter((h) => h !== idHechizo),
    hechizosGastados: [...f.hechizosGastados, idHechizo],
  });
  const eventos: Evento[] = [
    { tipo: "hechizoLanzado", actor: f.id, hechizo: idHechizo, objetivo: objetivo.id === f.id ? null : objetivo.id },
  ];

  const efecto = hechizo.efecto;
  switch (efecto.clase) {
    case "danoConSalvacion": {
      // El daño es fijo y quien lo recibe tira dados rojos para librarse: cada
      // 5 o 6 le quita un punto. No es la mecánica del combate, y por eso no
      // pasa por `resolverAtaque` ni cuenta calaveras.
      let rng = estado.rng;
      let salvados = 0;
      for (let i = 0; i < efecto.salvacion; i++) {
        const [cara, r] = tirarD6(rng);
        rng = r;
        if (cara >= 5) salvados++;
      }
      const dano = Math.max(0, efecto.dano - salvados);
      estado = { ...estado, rng };
      eventos.push({
        tipo: "danoDeHechizo",
        hechizo: idHechizo,
        objetivo: objetivo.id,
        dados: [],
        dano,
        ...marcaDormido(objetivo),
      });
      const [tras, ev] = aplicarDano(estado, figuraPorId(estado, objetivo.id)!, dano);
      estado = tras;
      eventos.push(...ev);
      break;
    }
    case "curar": {
      const o = figuraPorId(estado, objetivo.id)!;
      const puntos = Math.min(efecto.maximo, o.cuerpoMax - o.cuerpo);
      if (puntos > 0) {
        estado = conFigura(estado, { ...o, cuerpo: o.cuerpo + puntos } as Figura);
        eventos.push({ tipo: "curacion", figura: o.id, puntos });
      } else {
        // Curar a quien está intacto gastaba la carta y dejaba el diario igual
        // que una curación que sí funcionó.
        eventos.push({
          tipo: "hechizoSinEfecto",
          hechizo: idHechizo,
          objetivo: o.id,
          motivo: "yaEstabaSano",
        });
      }
      break;
    }
    case "bonusAtaque":
    case "bonusDefensa": {
      const o = figuraPorId(estado, objetivo.id)!;
      estado = conFigura(estado, {
        ...o,
        efectos: [
          ...o.efectos,
          {
            clase: efecto.clase,
            dados: efecto.dados,
            duracion: efecto.clase === "bonusAtaque" ? "siguienteAtaque" : "hastaRecibirDano",
          },
        ],
      } as Figura);
      eventos.push({
        tipo: "efectoDeHechizo",
        hechizo: idHechizo,
        clase: efecto.clase,
        objetivos: [o.id],
      });
      break;
    }
    case "dormir": {
      // Tres finales distintos que hasta T21 dejaban la misma línea: dormido,
      // no muerto —que no duerme— y mente más fuerte que la del lanzador. Quien
      // juega no tenía forma de saber cuál de los tres le había tocado.
      const o = figuraPorId(estado, objetivo.id)!;
      const sinEfecto = (motivo: "noMuerto" | "menteSuperior" | "sinObjetivo") =>
        eventos.push({ tipo: "hechizoSinEfecto", hechizo: idHechizo, objetivo: o.id, motivo });

      if (o.tipo !== "monstruo") sinEfecto("sinObjetivo");
      else if (MONSTRUOS[o.especie].noMuerto) sinEfecto("noMuerto");
      else if (MONSTRUOS[o.especie].mente > f.mente) sinEfecto("menteSuperior");
      else {
        estado = conFigura(estado, { ...o, dormido: true });
        eventos.push({
          tipo: "efectoDeHechizo",
          hechizo: idHechizo,
          clase: "dormir",
          objetivos: [o.id],
        });
      }
      break;
    }
    case "perderTurno": {
      // **Un solo objetivo, no la sala entera.** Hasta el 2026-09-06 esto
      // marcaba a todos los monstruos de la sala del objetivo, y la descripción
      // de la carta decía «el monstruo elegido»: una divergencia que T21 dejó
      // escrita sin resolver porque el reglamento no la decide —la p. 14 remite
      // a la carta del hechizo, y las cartas no las tenemos—. La resolvió Juan
      // Luis, que la buscó: «un pequeño remolino que envuelve a un único ser al
      // que se le lanza y lo deja un turno sin jugar». Está en el tablón, entre
      // sus autorizaciones.
      const o = figuraPorId(estado, objetivo.id)!;

      // Un héroe no tiene `pierdeTurno` —solo `Monstruo` lo lleva—, así que hoy
      // el remolino solo prende en un monstruo. Que se pueda lanzar también
      // sobre un héroe es tarea aparte: cambia la forma del estado y el paso de
      // turno, no esta línea.
      if (o.tipo !== "monstruo" || o.cuerpo <= 0) {
        eventos.push({
          tipo: "hechizoSinEfecto",
          hechizo: idHechizo,
          objetivo: objetivo.id,
          motivo: "sinObjetivo",
        });
        break;
      }

      estado = conFigura(estado, { ...o, pierdeTurno: true });
      eventos.push({
        tipo: "efectoDeHechizo",
        hechizo: idHechizo,
        clase: "perderTurno",
        objetivos: [o.id],
      });
      break;
    }
    case "invocar": {
      // El genio no se queda de acompañante: cae sobre el enemigo señalado y
      // se deshace. Una figura aliada permanente cambiaría el turno, el bando y
      // la IA entera, y eso es otra cosa, no un hechizo.
      const [res, rng] = resolverDanoDirecto(estado.rng, efecto.dados, dados);
      estado = { ...estado, rng };
      eventos.push({
        tipo: "danoDeHechizo",
        hechizo: idHechizo,
        objetivo: objetivo.id,
        dados: res.dados,
        dano: res.dano,
        ...marcaDormido(objetivo),
      });
      const [tras, ev] = aplicarDano(estado, figuraPorId(estado, objetivo.id)!, res.dano);
      estado = tras;
      eventos.push(...ev);
      break;
    }
    case "atravesarFiguras":
    case "atravesarMuros":
    case "movimientoExtra": {
      // Los tres son cargas que se gastan en el siguiente movimiento del
      // objetivo, que puede no ser quien las lanza. Por eso duran "mision":
      // el que las gasta es el movimiento, no el reloj del turno.
      const o = figuraPorId(estado, objetivo.id)!;
      estado = conFigura(estado, {
        ...o,
        efectos: [
          ...o.efectos,
          efecto.clase === "movimientoExtra"
            ? { clase: efecto.clase, dados: efecto.dados, duracion: "mision" as const }
            : { clase: efecto.clase, duracion: "mision" as const },
        ],
      } as Figura);
      eventos.push({
        tipo: "efectoDeHechizo",
        hechizo: idHechizo,
        clase: efecto.clase,
        objetivos: [o.id],
      });
      break;
    }
  }

  // El viento veloz no reabre un movimiento ya gastado: la carta dice que si lo
  // lanzas sobre ti ANTES de moverte tiras cuatro dados este turno, y si ya te
  // habías movido —o se lo echas a otro— los cuatro dados son de su próximo
  // turno. Las dos cosas salen solas de guardar la carga y gastarla al tirar.
  estado = { ...estado, turno: cerrarAccion(estado.turno) };
  return terminar(estado, eventos);
}

/** Quita la carga de viento veloz de una figura, que se gasta una sola vez. */
const gastarMovimientoExtra = (f: Figura): Figura => ({
  ...f,
  efectos: f.efectos.filter((x) => x.clase !== "movimientoExtra"),
}) as Figura;

// ------------------------------------------------------------ fin de turno

function terminarTurno(e: EstadoPartida): Resultado {
  // Si hay un monstruo actuando, se cierra solo su activación.
  if (esTurnoDeZargon(e) && e.turno.monstruoActivo) {
    const hechos = [...e.turno.monstruosHechos, e.turno.monstruoActivo];
    const quedan = monstruosActivables(e, hechos);

    // Si se movió o atacó ya está contado, y una línea de cierre sobraría. La
    // que hace falta es la contraria: un monstruo que se activa y no hace nada
    // dejaba el diario exactamente igual que antes, y eso se lee en la mesa
    // como «la aplicación está rota».
    const quieto: Evento[] =
      e.turno.haMovido || e.turno.haActuado
        ? []
        : [{ tipo: "monstruoSinActuar", monstruo: e.turno.monstruoActivo }];

    if (quedan.length > 0) {
      return terminar(
        {
          ...e,
          turno: { ...e.turno, monstruoActivo: null, monstruosHechos: hechos, movimientoTotal: null, movimientoRestante: 0 },
        },
        quieto,
      );
    }
    const { estado: avanzado, eventos: despertares } = avanzarActor({
      ...e,
      turno: { ...e.turno, monstruoActivo: null, monstruosHechos: hechos },
    });
    return terminar(avanzado, [
      ...quieto,
      ...despertares,
      { tipo: "cambioDeTurno", actor: siguienteActor(e) },
    ]);
  }

  // Zargon cierra su turno sin haber activado a nadie. Los dos motivos son
  // distintos en la mesa y la pantalla ya los distingue desde T18: en el turno
  // 1, con los héroes en el pasillo, lo normal es que no hayan descubierto a
  // nadie; «no queda ninguno» ahí suena a avería. El diario no distinguía
  // ninguno de los dos, porque no decía nada.
  const sinNadie: Evento[] =
    esTurnoDeZargon(e) && monstruosActivables(e).length === 0
      ? [
          {
            tipo: "zargonSinMonstruos",
            motivo: e.monstruosEnTablero.length === 0 ? "ningunoDescubierto" : "todosHanActuado",
          },
        ]
      : [];

  const { estado: avanzado, eventos: despertares } = avanzarActor(e);
  return terminar(avanzado, [
    ...sinNadie,
    ...despertares,
    { tipo: "cambioDeTurno", actor: siguienteActor(e) },
  ]);
}

const actorCaido = (e: EstadoPartida, actor: Actor): boolean =>
  actor !== "zargon" && (e.heroes.find((h) => h.id === actor)?.cuerpo ?? 1) <= 0;

// Un héroe a cuerpo 0 sale del tablero y no vuelve a tener turno: se salta al
// repartir el siguiente índice, tantas vueltas como haga falta. No hay riesgo
// de bucle infinito: `comprobarDesenlace` da la partida por perdida en cuanto
// no queda ningún héroe vivo, así que siempre hay como mínimo un actor en pie
// (o Zargon) antes de completar una vuelta entera a `orden`.
function proximoIndice(e: EstadoPartida): number {
  const total = e.turno.orden.length;
  let indice = (e.turno.indice + 1) % total;
  for (let vueltas = 0; vueltas < total && actorCaido(e, e.turno.orden[indice]!); vueltas++) {
    indice = (indice + 1) % total;
  }
  return indice;
}

const siguienteActor = (e: EstadoPartida): Actor => e.turno.orden[proximoIndice(e)]!;

function avanzarActor(e: EstadoPartida): { estado: EstadoPartida; eventos: Evento[] } {
  const indice = proximoIndice(e);
  const entraZargon = e.turno.orden[indice] === "zargon";

  // Cada monstruo dormido (Sueño) tira un dado al empezar la ronda de Zargon:
  // con un 6 se despierta, si no sigue durmiendo y su turno transcurre sin
  // actuar, como ya hacía.
  //
  // `pierdeTurno` (Tempestad, T84) se borra al SALIR del turno de Zargon, no al
  // entrar: el hechizo se lanza en el turno de un héroe, y el turno de Zargon
  // que viene a continuación es justo el que el monstruo tiene que perder.
  // Borrarlo al entrar, como se hacía, lo dejaba sin efecto en partida real.
  // «Lo deja un turno sin jugar» (Juan Luis, 2026-09-06, autorizaciones.md).
  const saleZargon = e.turno.orden[e.turno.indice] === "zargon";
  let rng = e.rng;
  const eventos: Evento[] = [];
  const monstruos = e.monstruos.map((m) => {
    let r: Monstruo = saleZargon && m.pierdeTurno ? { ...m, pierdeTurno: false } : m;
    if (entraZargon && r.dormido) {
      const [cara, rngNuevo] = tirarD6(rng);
      rng = rngNuevo;
      if (cara === 6) {
        eventos.push({ tipo: "dormidoDespierta", actor: r.id });
        r = { ...r, dormido: false };
      }
    }
    return r;
  });

  // Los efectos de duración "turno" caducan al pasar el turno. Los que cuelgan
  // de un movimiento o de un golpe se gastan donde pasa la cosa, no aquí.
  const heroes = e.heroes.map((h) => ({
    ...h,
    efectos: h.efectos.filter((x) => x.duracion !== "turno"),
  }));

  return {
    estado: {
      ...e,
      rng,
      heroes,
      monstruos,
      turno: {
        ...e.turno,
        indice,
        movimientoTotal: null,
        movimientoRestante: 0,
        haMovido: false,
        haActuado: false,
        movimientoCerrado: false,
        monstruoActivo: null,
        monstruosHechos: entraZargon ? [] : e.turno.monstruosHechos,
      },
    },
    eventos,
  };
}

// ------------------------------------------------------------ repetición

/**
 * Rehace la partida desde el estado inicial aplicando las acciones en orden.
 * Es lo que sostiene el «deshacer»: se descarta la última acción y se repite.
 * Las acciones ilegales se ignoran, para que un guardado antiguo no reviente.
 */
export function repetir(inicial: EstadoPartida, acciones: readonly Accion[]): EstadoPartida {
  let estado = inicial;
  for (const a of acciones) {
    const r = aplicarAccion(estado, a);
    if (r.ok) estado = r.estado;
  }
  return estado;
}

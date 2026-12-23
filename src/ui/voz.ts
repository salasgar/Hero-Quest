/**
 * El diario en voz alta (T72).
 *
 * `speechSynthesis` del navegador: sin red, sin clave y sin ficheros que
 * cargar, como los sonidos de T44. La cola la lleva el propio navegador —dos
 * llamadas a `speak()` seguidas se leen una detrás de otra sin que este
 * módulo tenga que encadenarlas— y lo único que hace falta llevar aparte es
 * si hay alguna lectura en curso, para que el turno de Zargon no atropelle
 * una frase a medias (`useTurnoDeZargon.ts`).
 *
 * Nada de Claude aquí: el narrador local es el que decide qué se lee (T39,
 * `TRASPASO.md`), esto solo lo pone en voz.
 */

import { useEffect, useRef, useState } from "react";

/** El sintetizador del navegador, o `null` si no lo hay (tests, navegador raro). */
function sintesis(): SpeechSynthesis | null {
  if (typeof window === "undefined" || !window.speechSynthesis) return null;
  return window.speechSynthesis;
}

const sinAcentos = (t: string) => t.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

// Las voces «compactas» son la prosodia más plana; las mejoradas lo dicen en el nombre.
const MARCAS_DE_CALIDAD = /enhanced|premium|natural|neural|mejorad|online/;
// Nombres de voces en español que traen los sistemas; de mejor esfuerzo, no una lista cerrada.
const NOMBRES_FEMENINOS = /female|mujer|monica|paulina|marisol|helena|laura|sabina|elena|lucia|carmen|isabela|francisca|soledad|angelica|esperanza|dalia|elvira|abril/;

/** Puntuación de una voz: el idioma manda, luego la calidad, luego «la narradora». */
function puntuar(v: SpeechSynthesisVoice): number {
  const lang = v.lang.toLowerCase().replace("_", "-");
  if (!lang.startsWith("es")) return -1;
  const nombre = sinAcentos(v.name);
  return (
    1 +
    (MARCAS_DE_CALIDAD.test(nombre) ? 4 : 0) +
    (lang === "es-es" ? 2 : 0) +
    (NOMBRES_FEMENINOS.test(nombre) ? 1 : 0)
  );
}

/**
 * La mejor voz en español de la lista; si no hay ninguna, la primera que haya.
 * En un empate gana la que viene antes, para que no cambie de una lectura a otra.
 */
export function elegirVoz(voces: readonly SpeechSynthesisVoice[]): SpeechSynthesisVoice | undefined {
  let mejor: SpeechSynthesisVoice | undefined;
  let puntos = 0;
  for (const v of voces) {
    const p = puntuar(v);
    if (p > puntos) {
      mejor = v;
      puntos = p;
    }
  }
  return mejor ?? voces[0];
}

// -------------------------------------------------------------- «¿está leyendo?»

/**
 * Cuántas lecturas hay pendientes ahora mismo (contador, no booleano): con
 * varias frases seguidas —el turno de Zargon encadenando acciones, como en
 * T44— cada `leerTexto` suma una al empezar y resta una al terminar, y «no
 * está leyendo» es que el contador llegue a cero, no que la última que se
 * pidió haya terminado.
 */
let pendientes = 0;
const oyentes = new Set<(leyendo: boolean) => void>();

function avisar(): void {
  const leyendo = pendientes > 0;
  oyentes.forEach((f) => f(leyendo));
}

/** Si hay una lectura en curso ahora mismo, en cualquier componente que lo pregunte. */
export function useVozLeyendo(): boolean {
  const [leyendo, setLeyendo] = useState(() => pendientes > 0);
  useEffect(() => {
    oyentes.add(setLeyendo);
    setLeyendo(pendientes > 0); // por si cambió entre el render y este efecto
    return () => {
      oyentes.delete(setLeyendo);
    };
  }, []);
  return leyendo;
}

// -------------------------------------------------------------- lectura

/** Un punto por debajo de 1 suena menos atropellado; sin poder oírlo aquí, se afina jugando. */
export const VELOCIDAD_POR_DEFECTO = 0.94;
export const TONO_POR_DEFECTO = 1.05;

/** Lee un texto en voz alta. Se resuelve cuando termina (o si no hay voz que leer con). */
export function leerTexto(texto: string, velocidad = VELOCIDAD_POR_DEFECTO, tono = TONO_POR_DEFECTO): Promise<void> {
  return new Promise((resolve) => {
    const synth = sintesis();
    if (!synth) {
      resolve();
      return;
    }
    const u = new SpeechSynthesisUtterance(texto);
    const voz = elegirVoz(synth.getVoices());
    if (voz) u.voice = voz;
    u.rate = velocidad;
    u.pitch = tono;

    pendientes += 1;
    avisar();
    const terminar = () => {
      pendientes = Math.max(0, pendientes - 1);
      avisar();
      resolve();
    };
    u.onend = terminar;
    u.onerror = terminar; // una voz que falla no debe dejar la mesa esperando para siempre

    try {
      synth.speak(u);
    } catch {
      terminar(); // navegador raro: la partida sigue igual, sin voz
    }
  });
}

/**
 * Corta la lectura en curso y vacía la cola. `cancel()` no dispara `onend` ni
 * `onerror` de las frases que todavía no habían empezado a sonar, así que el
 * contador se repone a mano en vez de esperar a que cada una avise.
 */
export function detenerLectura(): void {
  const synth = sintesis();
  if (synth) synth.cancel();
  pendientes = 0;
  avisar();
}

// -------------------------------------------------------------- silencio

const CLAVE_SILENCIO = "heroquest.voz-silenciada";

function leerSilencio(): boolean {
  try {
    return localStorage.getItem(CLAVE_SILENCIO) === "1";
  } catch {
    return false;
  }
}

function guardarSilencio(silenciada: boolean): void {
  try {
    localStorage.setItem(CLAVE_SILENCIO, silenciada ? "1" : "0");
  } catch {
    // sin sitio o sin permiso: no se recuerda, y no rompe nada más
  }
}

/** El botón de silencio de la voz, independiente del de los sonidos (T44). */
export function useSilencioDeVoz(): [boolean, () => void] {
  const [silenciada, setSilenciada] = useState(leerSilencio);
  const alternar = () =>
    setSilenciada((s) => {
      const nueva = !s;
      guardarSilencio(nueva);
      if (nueva) detenerLectura(); // silenciar a mitad de frase la corta, no la deja terminar
      return nueva;
    });
  return [silenciada, alternar];
}

// -------------------------------------------------------------- enganche al diario

/**
 * Lee cada línea nueva del diario, por índice, igual que `useSonidos` (T44)
 * cuenta hasta dónde ya ha sonado. `lineas` es el mismo array que pinta
 * `MasterLog`, así que la voz dice exactamente lo que hay en pantalla —el
 * informe o el relato, según lo que se tenga elegido—.
 */
export function useLecturaDeDiario(lineas: readonly { texto: string }[], activa: boolean): void {
  const contadas = useRef<number | null>(null);
  const total = lineas.length;

  useEffect(() => {
    // Primer render de esta partida (o de una recién cargada): no se lee lo
    // que ya había pasado antes de que esta pantalla existiera.
    if (contadas.current === null) {
      contadas.current = total;
      return;
    }
    const desde = contadas.current;
    contadas.current = total;
    if (!activa || total <= desde) return; // total < desde: fue un deshacer
    for (let i = desde; i < total; i++) void leerTexto(lineas[i]!.texto);
  }, [lineas, total, activa]);
}

import { afterEach, describe, expect, it, vi } from "vitest";
import { elegirVoz, leerTexto, TONO_POR_DEFECTO, VELOCIDAD_POR_DEFECTO } from "../src/ui/voz";

const voz = (name: string, lang: string) => ({ name, lang }) as SpeechSynthesisVoice;

describe("elegirVoz (T80)", () => {
  it("prefiere una voz mejorada a la compacta aunque venga después", () => {
    const v = elegirVoz([voz("Compacta", "es-ES"), voz("Lucía (Enhanced)", "es-ES"), voz("Alex", "en-US")]);
    expect(v?.name).toBe("Lucía (Enhanced)");
  });

  it("ignora tildes y mayúsculas al buscar la marca de calidad", () => {
    const v = elegirVoz([voz("Plana", "es-MX"), voz("Voz PREMIUM", "es-MX")]);
    expect(v?.name).toBe("Voz PREMIUM");
  });

  it("entre voces de igual calidad, prefiere es-ES y luego la que suena femenina", () => {
    expect(elegirVoz([voz("Diego", "es-MX"), voz("Jorge", "es-ES")])?.name).toBe("Jorge");
    expect(elegirVoz([voz("Jorge", "es-ES"), voz("Mónica", "es-ES")])?.name).toBe("Mónica");
  });

  it("en un empate gana la primera, para no cambiar de voz entre lecturas", () => {
    expect(elegirVoz([voz("Uno", "es-ES"), voz("Dos", "es-ES")])?.name).toBe("Uno");
  });

  it("una voz extranjera mejorada no gana a una española normal", () => {
    expect(elegirVoz([voz("Samantha (Enhanced)", "en-US"), voz("Jorge", "es-ES")])?.name).toBe("Jorge");
  });

  it("sin voces en español cae en la primera que haya, y con la lista vacía no rompe", () => {
    expect(elegirVoz([voz("Samantha", "en-US")])?.name).toBe("Samantha");
    expect(elegirVoz([])).toBeUndefined();
  });
});

describe("leerTexto (T80)", () => {
  afterEach(() => vi.unstubAllGlobals());

  function montarSintesis() {
    const dichas: { rate: number; pitch: number; voice: unknown; onend?: () => void }[] = [];
    class Enunciado {
      rate = 1;
      pitch = 1;
      voice: unknown = null;
      onend?: () => void;
      onerror?: () => void;
      constructor(public text: string) {}
    }
    vi.stubGlobal("SpeechSynthesisUtterance", Enunciado);
    vi.stubGlobal("window", {
      speechSynthesis: {
        getVoices: () => [voz("Compacta", "es-ES"), voz("Mónica (Premium)", "es-ES")],
        speak: (u: (typeof dichas)[number]) => {
          dichas.push(u);
          u.onend?.();
        },
        cancel: () => {},
      },
    });
    return dichas;
  }

  it("pasa velocidad y tono por defecto, y la voz elegida", async () => {
    const dichas = montarSintesis();
    await leerTexto("Hola");
    expect(dichas[0]!.rate).toBe(VELOCIDAD_POR_DEFECTO);
    expect(dichas[0]!.pitch).toBe(TONO_POR_DEFECTO);
    expect((dichas[0]!.voice as SpeechSynthesisVoice).name).toBe("Mónica (Premium)");
  });

  it("deja afinar velocidad y tono sin tocar nada más", async () => {
    const dichas = montarSintesis();
    await leerTexto("Hola", 0.8, 1.2);
    expect(dichas[0]!.rate).toBe(0.8);
    expect(dichas[0]!.pitch).toBe(1.2);
  });
});

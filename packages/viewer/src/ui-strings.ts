// Text docsxai itself emits into viewer pages and the Starlight site (button labels, announcements,
// empty and error states), in English and Spanish. One table per language, selected by the page
// language: a tag such as `es`, `es-ES` or `es_MX` selects Spanish, any other tag selects English.
// No DOM access, so the markup builders, the Starlight component sources and the browser runtime
// (overlay-runtime.ts, which bundles this file) share one source.
//
// A string may hold `{name}` placeholders, filled by `fmt`. Table text is trusted markup-safe text:
// it holds no `<`, `>`, `&`, `"`, `{` or `}` outside placeholders, so builders place it without
// escaping. Values passed to `fmt` are escaped (or are deliberate markup) by the caller. The Spanish
// copy addresses the reader as "tú" with imperatives ("Pulsa Ctrl+C"); control labels and shortcut
// descriptions are infinitives and nouns ("Copiar", "Reintentar", "Paso siguiente"). One term per
// concept: captura, paso, flujo, anotación, ID, visor.

export type UiLang = "en" | "es";

/** The kinds of value that get a copy button; the English phrase is the key in every language. */
export type CopyKind = "flow id" | "step id" | "viewer build" | "command";

export interface UiStrings {
  lang: UiLang;
  /** The language's own name, for the Starlight locale entry. */
  langLabel: string;
  siteTitle: string;
  skipToContent: string;
  /** `{stamp}` is the viewer build. */
  renderedBy: string;
  copy: {
    idle: string;
    done: string;
    fallback: string;
    /** Accessible name of a copy button: `{kind}`, `{value}`. */
    aria: string;
    announceDone: string;
    /** Viewer wording: `{kind}`, `{value}`. */
    announceFallback: string;
    /** Starlight wording: `{kind}`, `{value}`. */
    announceFallbackSite: string;
  };
  kinds: Record<CopyKind, string>;
  nav: { label: string; all: string; prev: string; next: string };
  shortcuts: {
    summary: string;
    /** `{what}` is `whatSteps` or `whatFlows`. */
    intro: string;
    whatSteps: string;
    whatFlows: string;
    /** Joins the keys of one shortcut, with its spaces. */
    or: string;
    opened: string;
    /** Description text by its English form (the key in `SHORTCUTS`). */
    descriptions: Readonly<Record<string, string>>;
    /** Flow-card navigation labels shown on the index page (where arrow/Home/End move between flows). */
    flowDescriptions: { next: string; prev: string; first: string; last: string };
    /** Key caps that differ from the English label. */
    keys: Readonly<Record<string, string>>;
  };
  step: {
    writeUp: string;
    /** `{id}` */
    shotAlt: string;
    /** Name used in the load announcement when the image has no alt text. */
    shotName: string;
    /** `{name}` */
    shotLoaded: string;
    /** `{n}`, `{total}`, `{title}` */
    position: string;
    /** `{n}`, `{total}`, `{title}` */
    flowPosition: string;
  };
  shot: {
    /** `{id}`, `{file}` */
    errorMsg: string;
    retry: string;
    retrying: string;
    /** "<prefix><n><one or many>" after a second failure. */
    stillPrefix: string;
    stillOne: string;
    stillMany: string;
    /** `{file}` */
    missingWhy: string;
    /** `{command}`, `{render}` */
    missingHow: string;
    /** `{run}`, `{render}` */
    unsafe: string;
    thumbFailed: string;
    thumbMissing: string;
  };
  index: {
    /** `{run}`, `{render}` */
    noFlows: string;
    /** `{run}`, `{render}` */
    noSteps: string;
    cardNoSteps: string;
    /** `{n}` */
    stepOne: string;
    stepMany: string;
    annOne: string;
    annMany: string;
  };
  notices: {
    /** `{tail}` is `noCallouts`. */
    unparsable: string;
    noList: string;
    noCallouts: string;
    /** `{n}` */
    skippedOne: string;
    skippedMany: string;
  };
  site: {
    description: string;
    noFlows: string;
    flowsLabel: string;
    /** `{id}` */
    missingWhy: string;
    /** `{command}` */
    missingHow: string;
    /** `{id}` */
    errorMsg: string;
    /** `{copy}` */
    stepId: string;
    /** Accessible name of the link that enlarges a screenshot: `{id}`. */
    zoomOpen: string;
    /** Visible hint on the screenshot that it enlarges on tap. */
    zoomHint: string;
    /** Accessible name of the full-size screenshot dialog. */
    zoomDialog: string;
    /** The dialog's close button. */
    zoomClose: string;
  };
}

const EN: UiStrings = {
  lang: "en",
  langLabel: "English",
  siteTitle: "Documentation",
  skipToContent: "Skip to content",
  renderedBy: "Rendered by {stamp}.",
  copy: {
    idle: "Copy",
    done: "Copied",
    fallback: "Press Ctrl+C",
    aria: "Copy {kind} {value}",
    announceDone: "Copied {kind} {value} to the clipboard.",
    announceFallback:
      "Clipboard unavailable. {kind} {value} is selected. Press Ctrl+C (Cmd+C on Mac) to copy.",
    announceFallbackSite:
      "Clipboard unavailable. The {kind} {value} is selected. Press Ctrl+C (Cmd+C on Mac) to copy.",
  },
  kinds: {
    "flow id": "flow id",
    "step id": "step id",
    "viewer build": "viewer build",
    command: "command",
  },
  nav: {
    label: "Flows",
    all: "All flows",
    prev: "Previous flow: {name}",
    next: "Next flow: {name}",
  },
  shortcuts: {
    summary: "Keyboard shortcuts",
    intro:
      "Arrow keys, j/k and Home/End move between {what}. Keys are ignored while you type in a field (except Esc, which still hides an open call-out) or hold Ctrl, Alt or Cmd.",
    whatSteps: "steps",
    whatFlows: "flows",
    or: " or ",
    opened: "Keyboard shortcuts opened.",
    descriptions: {
      "Next step": "Next step",
      "Previous step": "Previous step",
      "First step": "First step",
      "Last step": "Last step",
      "Next flow": "Next flow",
      "Previous flow": "Previous flow",
      "Hide the open call-out": "Hide the open call-out",
      "Open this list": "Open this list",
    },
    flowDescriptions: {
      next: "Next flow",
      prev: "Previous flow",
      first: "First flow",
      last: "Last flow",
    },
    keys: {},
  },
  step: {
    writeUp: "Step write-up",
    shotAlt: "Screenshot of step {id}",
    shotName: "Screenshot",
    shotLoaded: "{name} loaded.",
    position: "Step {n} of {total}: {title}",
    flowPosition: "Flow {n} of {total}: {title}",
  },
  shot: {
    errorMsg:
      "Could not load screenshot for step {id}. Check that {file} is next to this page, then press Retry.",
    retry: "Retry",
    retrying: "Retrying\u2026",
    stillPrefix: "Still not loading after ",
    stillOne: " try. ",
    stillMany: " tries. ",
    missingWhy: "Missing screenshot: {file} was not found when this page was built.",
    missingHow: "Capture it again with {command} and then run {render}.",
    unsafe:
      "Step name cannot be used as a file name (avoid /, backslash, .., :, or control chars); screenshot and write-up skipped. Rename it in the flow file, then run {run} and {render}.",
    thumbFailed: "Thumbnail failed to load. Open the flow to retry.",
    thumbMissing: "No screenshot yet. Open the flow to see how to capture it.",
  },
  index: {
    noFlows: "No flows yet. Run {run}, then {render}.",
    noSteps: "No steps in this flow yet. Capture it with {run}, then run {render}.",
    cardNoSteps: "No steps yet",
    stepOne: "{n} step",
    stepMany: "{n} steps",
    annOne: "{n} annotation",
    annMany: "{n} annotations",
  },
  notices: {
    unparsable: "annotations.json could not be parsed, {tail}",
    noList: "annotations.json has no annotations list, {tail}",
    noCallouts: "so screenshots appear without call-outs. Fix the file, then run docsxai render.",
    skippedOne:
      "{n} annotation skipped: needs a step name and a string copy field. Fix it in annotations.json, then run docsxai render.",
    skippedMany:
      "{n} annotations skipped: each needs a step name and a string copy field. Fix them in annotations.json, then run docsxai render.",
  },
  site: {
    description: "Step-by-step flows with annotated screenshots.",
    noFlows: "_(no flows yet: run `docsxai run`, then build the site again)_",
    flowsLabel: "Flows",
    missingWhy: "Missing screenshot for step {id}: file not found when this site was built.",
    missingHow: "Capture it with {command} and then build the site again.",
    errorMsg: "Could not load screenshot for step {id}. Check your connection, then press Retry.",
    stepId: "Step id {copy}",
    zoomOpen: "Enlarge screenshot of step {id}",
    zoomHint: "Enlarge",
    zoomDialog: "Full-size screenshot",
    zoomClose: "Close",
  },
};

const ES: UiStrings = {
  lang: "es",
  langLabel: "Español",
  siteTitle: "Documentación",
  skipToContent: "Saltar al contenido",
  renderedBy: "Generado con {stamp}.",
  copy: {
    idle: "Copiar",
    done: "Copiado",
    fallback: "Pulsa Ctrl+C",
    aria: "Copiar {kind} {value}",
    announceDone: "Copiado al portapapeles: {kind} {value}.",
    announceFallback:
      "Portapapeles no disponible. Texto seleccionado: {kind} {value}. Pulsa Ctrl+C (Cmd+C en Mac).",
    announceFallbackSite:
      "Portapapeles no disponible. Texto seleccionado: {kind} {value}. Pulsa Ctrl+C (Cmd+C en Mac).",
  },
  kinds: {
    "flow id": "ID del flujo",
    "step id": "ID del paso",
    "viewer build": "versión del visor",
    command: "comando",
  },
  nav: {
    label: "Flujos",
    all: "Todos los flujos",
    prev: "Flujo anterior: {name}",
    next: "Flujo siguiente: {name}",
  },
  shortcuts: {
    summary: "Atajos de teclado",
    intro:
      "Las flechas, j/k e Inicio/Fin permiten moverse entre {what}. Las teclas se ignoran al escribir en un campo (salvo Esc, que sigue ocultando la anotación abierta) o con Ctrl, Alt o Cmd pulsadas.",
    whatSteps: "pasos",
    whatFlows: "flujos",
    or: " o ",
    opened: "Lista de atajos abierta.",
    descriptions: {
      "Next step": "Paso siguiente",
      "Previous step": "Paso anterior",
      "First step": "Primer paso",
      "Last step": "Último paso",
      "Next flow": "Flujo siguiente",
      "Previous flow": "Flujo anterior",
      "Hide the open call-out": "Ocultar la anotación abierta",
      "Open this list": "Abrir esta lista",
    },
    flowDescriptions: {
      next: "Flujo siguiente",
      prev: "Flujo anterior",
      first: "Primer flujo",
      last: "Último flujo",
    },
    keys: { Home: "Inicio", End: "Fin" },
  },
  step: {
    writeUp: "Descripción del paso",
    shotAlt: "Captura del paso {id}",
    shotName: "Captura",
    shotLoaded: "{name} cargada.",
    position: "Paso {n} de {total}: {title}",
    flowPosition: "Flujo {n} de {total}: {title}",
  },
  shot: {
    errorMsg:
      "No se pudo cargar la captura del paso {id}. Comprueba que {file} sigue junto a esta página y pulsa Reintentar.",
    retry: "Reintentar",
    retrying: "Cargando\u2026",
    stillPrefix: "Sigue sin cargar tras ",
    stillOne: " intento. ",
    stillMany: " intentos. ",
    missingWhy: "Falta la captura: no se encontró {file} al generar esta página.",
    missingHow: "Para capturarla de nuevo, ejecuta {command} y después {render}.",
    unsafe:
      "El nombre del paso no sirve como nombre de archivo (evita /, barra invertida, .., : o caracteres de control); se omitieron la captura y la descripción. Renómbralo en el archivo del flujo y ejecuta {run} y {render}.",
    thumbFailed: "No se pudo cargar la miniatura. Abre el flujo para reintentar.",
    thumbMissing: "Aún no hay captura. Abre el flujo para ver cómo capturarla.",
  },
  index: {
    noFlows: "Aún no hay flujos. Ejecuta {run} y después {render}.",
    noSteps: "Este flujo aún no tiene pasos. Captúralo con {run} y ejecuta {render}.",
    cardNoSteps: "Aún no hay pasos",
    stepOne: "{n} paso",
    stepMany: "{n} pasos",
    annOne: "{n} anotación",
    annMany: "{n} anotaciones",
  },
  notices: {
    unparsable: "No se pudo analizar annotations.json, {tail}",
    noList: "annotations.json no tiene lista de anotaciones, {tail}",
    noCallouts:
      "por lo que las capturas se muestran sin anotaciones. Corrige el archivo y ejecuta docsxai render.",
    skippedOne:
      "Se omitió {n} anotación: necesita el nombre de un paso y un campo copy de texto. Corrígela en annotations.json y ejecuta docsxai render.",
    skippedMany:
      "Se omitieron {n} anotaciones: cada una necesita el nombre de un paso y un campo copy de texto. Corrígelas en annotations.json y ejecuta docsxai render.",
  },
  site: {
    description: "Flujos paso a paso con capturas anotadas.",
    noFlows: "_(aún no hay flujos: ejecuta `docsxai run` y vuelve a generar el sitio)_",
    flowsLabel: "Flujos",
    missingWhy: "Falta la captura del paso {id}: no se encontró al generar este sitio.",
    missingHow: "Para capturarla, usa {command} y vuelve a generar el sitio.",
    errorMsg:
      "No se pudo cargar la captura del paso {id}. Comprueba tu conexión y pulsa Reintentar.",
    stepId: "ID del paso {copy}",
    zoomOpen: "Ampliar la captura del paso {id}",
    zoomHint: "Ampliar",
    zoomDialog: "Captura a tamaño completo",
    zoomClose: "Cerrar",
  },
};

/** Every language the tables cover. */
export const UI_TABLES: Readonly<Record<UiLang, UiStrings>> = { en: EN, es: ES };

/**
 * The table language for a locale tag: `es`, `es-ES`, `es_MX` and `ES` select Spanish; an empty,
 * missing or unknown tag selects English.
 */
export function uiLang(tag: string | null | undefined): UiLang {
  if (typeof tag !== "string") return "en";
  const primary = tag.trim().toLowerCase().split(/[-_]/, 1)[0];
  return primary === "es" ? "es" : "en";
}

/**
 * What to tell the operator when a `--lang` tag is set but has no table, so the pages come out in
 * English. Nothing for a missing or blank tag, or one that selects `en` or `es`.
 */
export function langFallbackWarning(tag: string | null | undefined): string | undefined {
  if (typeof tag !== "string" || tag.trim() === "") return undefined;
  const primary = tag.trim().toLowerCase().split(/[-_]/, 1)[0];
  if (primary === "en" || primary === "es") return undefined;
  return `lang ${JSON.stringify(tag.trim())} has no text table (en and es only), so the pages use English`;
}

/** The strings for a locale tag (see `uiLang`). */
export function uiStrings(tag?: string | null): UiStrings {
  return UI_TABLES[uiLang(tag)];
}

/** Fills `{name}` placeholders. A name with no value stays as written; values are not re-scanned. */
export function fmt(template: string, vars: Readonly<Record<string, string | number>>): string {
  return template.replace(/\{(\w+)\}/g, (m, key: string) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : m,
  );
}

const VARIANT_LOCALE = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8}){0,2}$/;

/** Color scheme names a matrix variant id carries. */
const SCHEMES = new Set(["light", "dark"]);

/**
 * Viewport names a matrix variant id carries: the engine's presets and the size tokens `xs` to
 * `2xl`, each optionally followed by a width (`mobile-390`), plus a bare width (`1280`) or size
 * (`1440x900`). Several of the size tokens are also language codes, so a segment has to be tried
 * here before it is taken for a locale.
 */
const VIEWPORT_NAME =
  /^(?:(?:desktop|tablet|mobile|xs|sm|md|lg|xl|2xl)(?:-\d+)?|\d{3,4}|\d+x\d+)$/i;

/**
 * The locale a matrix variant flow name carries. A variant flow is `<flow>/<variant id>` and the
 * id is `<locale>.<color scheme>.<viewport>` with the axes the matrix does not name left out. The
 * locale is the first dotted part when it is not a known color scheme or viewport name and looks
 * like a tag, so `sm` and `light.1280` carry none. Only the last `/` part is the id, which also
 * reads `<flow>/<step>/<id>`. A plain flow has none.
 */
export function variantLocale(flow: string): string | undefined {
  const slash = flow.lastIndexOf("/");
  if (slash < 0) return undefined;
  const first = flow.slice(slash + 1).split(".", 1)[0] ?? "";
  if (SCHEMES.has(first.toLowerCase()) || VIEWPORT_NAME.test(first)) return undefined;
  return VARIANT_LOCALE.test(first) ? first : undefined;
}

/** Page language for a flow: its variant locale when it has one, else `fallback`. */
export function flowUiLang(flow: string, fallback?: string | null): UiLang {
  return uiLang(variantLocale(flow) ?? fallback);
}

/**
 * Width in `ch` for the Retry button: the longer of its two labels plus one, so "Retry" and its
 * working label never change the button's width.
 */
export function retryWidthCh(ui: UiStrings): number {
  return Math.max(ui.shot.retry.length, ui.shot.retrying.length) + 1;
}

/** `s` as a double-quoted JavaScript string literal, safe inside `<script>` and older JS parsers. */
export function jsString(s: string): string {
  return JSON.stringify(s)
    .replace(/</g, "\\u003c")
    .replace(/\u2026/g, "\\u2026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/**
 * A template as a JavaScript concatenation, each `{name}` becoming the identifier of that name:
 * `"Copied {kind} {value}."` gives `"Copied " + kind + " " + value + "."`.
 */
export function jsConcat(template: string): string {
  const parts = template.split(/\{(\w+)\}/);
  return parts
    .map((p, i) => (i % 2 === 1 ? p : p === "" ? "" : jsString(p)))
    .filter((p) => p !== "")
    .join(" + ");
}

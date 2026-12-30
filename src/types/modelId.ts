// Source unique de la comparaison de modèles : sans suffixe « [..] » (ex. [1m]), sans casse.
export const normModel = (m: string): string => m.replace(/\[[^\]]*\]/g, "").trim().toLowerCase();

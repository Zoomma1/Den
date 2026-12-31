// Importé en premier par main.ts : évalué avant les autres imports (hoistés), donc avant tout usage de l'env.
import { scrubApiKey } from "./claudeBinary";

scrubApiKey(process.env);

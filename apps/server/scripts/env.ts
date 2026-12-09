// Makes sure .env has SPAMLOG_TOKEN, so the web app can read it before the server starts.
import { envToken } from "../src/envtoken.js";

envToken();

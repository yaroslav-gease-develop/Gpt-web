import pg from "pg";
import { makeParentPasswordHash, normalizeParentLogin } from "./accounts.mjs";

const parentId = Number(process.argv[2]);
const login = normalizeParentLogin(process.argv[3]);
const connectionString = process.env.DATABASE_URL;
if (!connectionString || !Number.isInteger(parentId) || parentId < 1 ||
    parentId > 2147483647 || !login || login.length > 200 || process.stdin.isTTY) {
  console.error("Set DATABASE_URL and pass the parent ID, login, and password through standard input.");
  process.exitCode = 1;
} else {
  let password = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    password += chunk;
    if (password.length > 258) break;
  }
  password = password.replace(/\r?\n$/, "");
  if (password.length < 12 || password.length > 256 || !password.trim()) {
    console.error("The password must contain at least 12 and at most 256 characters.");
    process.exitCode = 1;
  } else {
    const client = new pg.Client({ connectionString });
    try {
      await client.connect();
      await client.query("INSERT INTO parent_accounts (parent_id, login, password_hash) VALUES ($1, $2, $3)",
        [parentId, login, await makeParentPasswordHash(password)]);
      console.log("The parent account was created.");
    } catch (error) {
      console.error(error.code === "23505" ? "The parent account or login already exists."
        : error.code === "23503" ? "The specified parent does not exist." : "The parent account could not be created.");
      process.exitCode = 1;
    } finally {
      await client.end();
    }
  }
}

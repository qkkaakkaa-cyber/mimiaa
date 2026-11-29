import { resolve } from "node:path";
import kpos from "../app/lib/kpos-works.cjs";

const { KPOSWorks } = kpos;
const [instruction, output] = process.argv.slice(2);
if (!instruction || !output) {
  console.error("用法：node scripts/receive-kpos-work.mjs <交接指令.json> <素材目录>");
  process.exit(2);
}
let token = process.env.KPOS_TOKEN || "";
let account = null;
let createdSession = false;
const work = new KPOSWorks({
  directory: resolve(output),
  credentials: {
    available: () => true,
    get: () => token,
    account: () => account,
    save: (newToken, owner, name) => { token = newToken; account = { owner, name }; createdSession = true; },
  },
});
try {
  if (token) {
    const { user } = await work.request("/me");
    if (user?.workspace !== "th" || !user.employee_id) throw new Error("请使用泰国 KPOS 登录凭证。");
    account = { owner: user.employee_id, name: user.name };
  } else {
    await work.connect(process.env.KPOS_EMPLOYEE_ID);
  }
  const result = await work.importFile(resolve(instruction));
  process.stdout.write(JSON.stringify(result) + "\n");
} catch (error) {
  console.error(error.message || "KPOS 作品接收失败。");
  process.exitCode = 1;
} finally {
  if (createdSession) await work.request("/logout", { body: {} }).catch(() => {});
}

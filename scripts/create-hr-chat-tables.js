// ------------------------------------------------------
// backend/scripts/create-hr-chat-tables.js
// ------------------------------------------------------
// Creates the 2 app-owned tables behind the employee <-> HR chat
// (routes/hrChat.js): HrChatThreads and HrChatMessages. .sync() =
// create-if-missing, never alters or drops; safe to re-run.
import { HrChatThread, HrChatMessage } from "../models/HrChat.js";

const run = async () => {
    try {
        await HrChatThread.sync();
        console.log("✅ HrChatThreads ready");
        await HrChatMessage.sync();
        console.log("✅ HrChatMessages ready");
        process.exit(0);
    } catch (err) {
        console.error("❌ Failed to create HR chat tables:", err);
        process.exit(1);
    }
};

run();

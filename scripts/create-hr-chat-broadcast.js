// backend/scripts/create-hr-chat-broadcast.js
// 2026-12-21: HR chat broadcast -- creates HrChatBroadcasts and adds the
// nullable HrChatMessages.broadcastId column. Safe to re-run.
import { sequelizeUtf8 } from "../config/db.js";
import { HrChatBroadcast } from "../models/HrChat.js";

const run = async () => {
    try {
        await HrChatBroadcast.sync();
        console.log("= HrChatBroadcasts ready");
        const [rows] = await sequelizeUtf8.query("SHOW COLUMNS FROM HrChatMessages LIKE 'broadcastId'");
        if (rows.length) console.log("= HrChatMessages.broadcastId already there");
        else {
            await sequelizeUtf8.query("ALTER TABLE HrChatMessages ADD COLUMN broadcastId INT NULL");
            console.log("+ HrChatMessages.broadcastId");
        }
        process.exit(0);
    } catch (err) {
        console.error("❌", err);
        process.exit(1);
    }
};
run();

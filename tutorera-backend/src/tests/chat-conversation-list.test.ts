import User from "../models/User.model";
import Conversation from "../models/Conversation.model";
import { getMyConversations } from "../controllers/chat.controller";
import type { AuthRequest } from "../types";

jest.mock("../utils/sendEmail", () => jest.fn().mockResolvedValue(undefined));

function mockRes() {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
}

describe("GET /chat/conversations (getMyConversations)", () => {
  it("lists conversations for a student without throwing", async () => {
    const student = await User.create({ name: "Student", email: "chat-list-student@test.com", password: "password123", role: "student" });
    const tutor = await User.create({ name: "Tutor", email: "chat-list-tutor@test.com", password: "password123", role: "tutor" });
    await Conversation.create({ student: student._id, tutor: tutor._id });

    const res = mockRes();
    await getMyConversations({ user: student, query: {} } as unknown as AuthRequest, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const body = res.json.mock.calls[0][0];
    expect(body.conversations).toHaveLength(1);
    expect(body.conversations[0].tutor.name).toBe("Tutor");
    expect(body.conversations[0].booking).toBeNull();
  });
});

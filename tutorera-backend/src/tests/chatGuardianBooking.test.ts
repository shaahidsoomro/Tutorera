// Audit B8: on a parent-posted booking `student` is the child and `parent` the guardian.
// The guardian must be able to open the booking conversation, under their own identity.
const mockBookingFindById = jest.fn();
const mockConvFindOne = jest.fn();
const mockConvFindOneAndUpdate = jest.fn();
const mockConvFindByIdAndUpdate = jest.fn().mockResolvedValue({});
const mockEligible = jest.fn();

jest.mock("../models/Booking.model", () => ({ __esModule: true, default: { findById: mockBookingFindById } }));
jest.mock("../models/Conversation.model", () => ({
  __esModule: true,
  default: { findOne: mockConvFindOne, findOneAndUpdate: mockConvFindOneAndUpdate, findByIdAndUpdate: mockConvFindByIdAndUpdate },
}));
jest.mock("../models/Message.model", () => ({ __esModule: true, default: {} }));
jest.mock("../models/Bid.model", () => ({ __esModule: true, default: {} }));
jest.mock("../models/Request.model", () => ({ __esModule: true, default: {} }));
jest.mock("../utils/socket", () => ({ sendNotification: jest.fn() }));
jest.mock("../services/chatAccess.service", () => ({ isConversationStudentEligible: mockEligible }));

import { getOrCreateConversation } from "../controllers/chat.controller";

const ids = { child: "c1", parent: "p1", tutor: "t1", stranger: "x1" };
const booking = { student: ids.child, parent: ids.parent, tutor: ids.tutor };

function run(userId: string) {
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  return getOrCreateConversation({ body: { bookingId: "b1" }, user: { _id: userId } } as any, res).then(() => res);
}

function populated(value: unknown) {
  const q: any = { populate: jest.fn() };
  q.populate.mockReturnValue(q);
  q.then = (resolve: (v: unknown) => unknown) => resolve(value);
  return q;
}

describe("getOrCreateConversation on a parent-posted booking (B8)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockBookingFindById.mockResolvedValue(booking);
    mockEligible.mockResolvedValue(true);
    mockConvFindOne.mockReturnValue(populated(null));
    mockConvFindOneAndUpdate.mockReturnValue(populated({ _id: "conv1" }));
  });

  it("lets the guardian open the conversation under their own identity", async () => {
    const res = await run(ids.parent);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(mockEligible).toHaveBeenCalledWith(ids.parent);
    expect(mockConvFindOneAndUpdate.mock.calls[0][0]).toEqual({ student: ids.parent, tutor: ids.tutor });
  });

  it("opens the guardian pair for the tutor too", async () => {
    const res = await run(ids.tutor);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(mockConvFindOneAndUpdate.mock.calls[0][0]).toEqual({ student: ids.parent, tutor: ids.tutor });
  });

  it("keeps the child's own pair for the child", async () => {
    await run(ids.child);
    expect(mockEligible).toHaveBeenCalledWith(ids.child);
    expect(mockConvFindOneAndUpdate.mock.calls[0][0]).toEqual({ student: ids.child, tutor: ids.tutor });
  });

  it("still rejects an unrelated user", async () => {
    const res = await run(ids.stranger);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(mockConvFindOneAndUpdate).not.toHaveBeenCalled();
  });
});

import User from "../models/User.model";
import Booking from "../models/Booking.model";
import { getMyBookings } from "../controllers/booking.controller";
import type { AuthRequest } from "../types";

jest.mock("../utils/sendEmail", () => jest.fn().mockResolvedValue(undefined));

function mockRes() {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
}

describe("GET /bookings (getMyBookings)", () => {
  it("lists a user's bookings without throwing and returns the scheduling fields the dashboards read", async () => {
    const student = await User.create({ name: "Student", email: "list-student@test.com", password: "password123", role: "student" });
    const tutor = await User.create({ name: "Tutor", email: "list-tutor@test.com", password: "password123", role: "tutor" });
    const scheduledStartAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    await Booking.create({
      student: student._id,
      tutor: tutor._id,
      amount: 2500,
      finalAgreedRate: 2500,
      subtotal: 2500,
      studentTotal: 2600,
      studentFee: 100,
      tutorNet: 2000,
      feeConfig: {},
      schedule: "Monday 17:00",
      currency: "PKR",
      scheduledStartAt,
      preferredDays: ["monday"],
      preferredStartTime: "17:00",
    });

    const res = mockRes();
    await getMyBookings({ user: student, query: {} } as unknown as AuthRequest, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const body = res.json.mock.calls[0][0];
    expect(body.total).toBe(1);
    expect(body.bookings).toHaveLength(1);
    const [booking] = body.bookings;
    expect(booking.tutor.name).toBe("Tutor");
    expect(booking.studentTotal).toBe(2600);
    expect(new Date(booking.scheduledStartAt).getTime()).toBe(scheduledStartAt.getTime());
    expect(booking.preferredDays).toEqual(["monday"]);
    expect(booking).toHaveProperty("nextOccurrence");
  });
});

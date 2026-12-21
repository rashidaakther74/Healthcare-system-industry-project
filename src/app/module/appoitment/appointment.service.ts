import { addMinutes, isBefore, isSameDay, subHours } from "date-fns";
import httpStatus from "http-status";
import PDFDocument from "pdfkit";
import {
    AppointmentStatus,
    PaymentStatus,
    Role,
    ScheduleStatus,
} from "../../../generated/prisma/enums";
import type { AppointmentWhereInput } from "../../../generated/prisma/models";
import config from "../../config";
import type { IQuery, IRequestUser } from "../../interfaces";
import { getBkashIdToken } from "../../lib/bkash";
import { transporter } from "../../lib/nodemailer";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../utils/AppError";
import {
    IBookAppointmentPayload,
    ICancelAppointmentPayload,
    IPayAppointmentPayload,
    IUpdateAppointmentStatusPayload,
} from "./appointment.interface";

const bookAppointment = async (payload: IBookAppointmentPayload, user: IRequestUser) => {
    const prepared = await prisma.$transaction(async (tx) => {
        const patient = await tx.patient.findUnique({
            where: { userId: user.userId },
        });

        if (!patient) {
            throw new AppError(httpStatus.NOT_FOUND, "Patient Profile Not Found");
        }

        const schedule = await tx.schedule.findUnique({
            where: { id: payload.scheduleId },
            include: { doctor: true },
        });

        if (!schedule || schedule.isDeleted) {
            throw new AppError(httpStatus.NOT_FOUND, "Schedule Not Found");
        }

        if (schedule.status !== ScheduleStatus.PUBLISHED) {
            throw new AppError(
                httpStatus.BAD_REQUEST,
                "This Schedule Is Not Published Yet",
            );
        }

        const now = new Date();

        if (!isSameDay(now, schedule.startDateTime)) {
            throw new AppError(
                httpStatus.BAD_REQUEST,
                "This Schedule Is Not Available Today",
            );
        }

        if (!isBefore(now, schedule.startDateTime)) {
            throw new AppError(
                httpStatus.BAD_REQUEST,
                "This Schedule Has Already Started",
            );
        }

        const existingAppointment = await tx.appointment.findFirst({
            where: {
                patientId: patient.id,
                scheduleId: schedule.id,
                // status : { not : AppointmentStatus.CANCELLED }
            },
        });

        if (existingAppointment?.status === AppointmentStatus.PENDING) {
            throw new AppError(httpStatus.BAD_REQUEST, "You Already Have A Pending Appointment. Please Pay For That");
        }
        if (existingAppointment?.status === AppointmentStatus.CONFIRMED) {
            throw new AppError(httpStatus.BAD_REQUEST, "You Already Have A Confirmed Appointment.");
        }
        if (existingAppointment?.status === AppointmentStatus.ONGOING) {
            throw new AppError(httpStatus.BAD_REQUEST, "You Already Have A Ongoing Appointment");
        }
        if (existingAppointment?.status === AppointmentStatus.COMPLETED) {
            throw new AppError(httpStatus.BAD_REQUEST, "You Already Have Completed An Appointment On This Schedule. Please Try Again Another Day");
        }

        if (schedule.availableSlots === 0) {
            throw new AppError(httpStatus.BAD_REQUEST, "This Schedule Is Fully Booked");
        }

        if (!schedule.doctor.consultationFee) {
            throw new AppError(
                httpStatus.BAD_REQUEST,
                "Doctor Has Not Set A Consultation Fee Yet",
            );
        }

        const amount = schedule.doctor.consultationFee.toString();

        const appointment = await tx.appointment.create({
            data: {
                status: AppointmentStatus.PENDING,
                patientId: patient.id,
                doctorId: schedule.doctor.id,
                scheduleId: schedule.id,
            },
        });

        return {
            appointment,
            amount,
        };
    }, {
        maxWait: 10000,
        timeout: 30000,
    });

    const bkashIdToken = await getBkashIdToken();

    if (!bkashIdToken) {
        await prisma.appointment.delete({ where: { id: prepared.appointment.id } }).catch(() => { });
        throw new AppError(httpStatus.BAD_GATEWAY, "No Bkash Access Token Found!");
    }

    const bkashCreatePaymentResponse = await fetch(
        `${config.bkash_base_url}/tokenized/checkout/create`,
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Accept: "application/json",
                Authorization: bkashIdToken,
                "X-App-Key": config.bkash_app_key,
            },
            body: JSON.stringify({
                mode: "0011",
                payerReference: user.email,
                callbackURL: `${config.bkash_callback_url}/appointment/book-appointment/payment/callback`,
                amount: prepared.amount,
                currency: "BDT",
                intent: "sale",
                merchantInvoiceNumber: prepared.appointment.id,
            }),
        },
    );

    const bkashCreatePaymentResult = await bkashCreatePaymentResponse.json();

    if (!bkashCreatePaymentResponse.ok || !bkashCreatePaymentResult?.bkashURL || !bkashCreatePaymentResult?.paymentID) {
        await prisma.appointment.delete({ where: { id: prepared.appointment.id } }).catch(() => { });
        throw new AppError(
            httpStatus.BAD_GATEWAY,
            bkashCreatePaymentResult?.statusMessage || "Failed to initiate bKash payment",
        );
    }

    try {
        await prisma.payment.create({
            data: {
                merchantInvoiceNumber: bkashCreatePaymentResult.merchantInvoiceNumber ?? prepared.appointment.id,
                appointmentId: prepared.appointment.id,
                amount: prepared.amount,
                gatewayResponse: bkashCreatePaymentResult,
                bkashPaymentId: bkashCreatePaymentResult.paymentID,
                payarReference: user.email,
            },
        });
    } catch (error) {
        await prisma.appointment.delete({ where: { id: prepared.appointment.id } }).catch(() => { });
        throw error;
    }

    return {
        paymentUrl: bkashCreatePaymentResult.bkashURL,
    };
};

const payAppointment = async (payload: IPayAppointmentPayload, user: IRequestUser) => {
    const appointmentId = payload.appointmentId;

    const existingAppointment = await prisma.appointment.findUnique({
        where: {
            id: appointmentId,
        },
        include: {
            schedule: {
                include: {
                    doctor: true,
                },
            },
        },
    });

    if (!existingAppointment) {
        throw new AppError(httpStatus.NOT_FOUND, "Appointment Does Not Exists");
    }

    if (existingAppointment.status !== "PENDING") {
        throw new AppError(httpStatus.BAD_REQUEST, "Appointment Is Not Pending!");
    }

    if (!existingAppointment.schedule.doctor.consultationFee) {
        throw new AppError(
            httpStatus.BAD_REQUEST,
            "Doctor Has Not Set A Consultation Fee Yet",
        );
    }

    const amount = existingAppointment.schedule.doctor.consultationFee.toString();
    const bkashIdToken = await getBkashIdToken();

    if (!bkashIdToken) {
        throw new AppError(httpStatus.BAD_GATEWAY, "No Bkash Access Token Found!");
    }

    const bkashCreatePaymentResponse = await fetch(
        `${config.bkash_base_url}/tokenized/checkout/create`,
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Accept: "application/json",
                Authorization: bkashIdToken,
                "X-App-Key": config.bkash_app_key,
            },
            body: JSON.stringify({
                mode: "0011",
                payerReference: user.email,
                callbackURL: `${config.bkash_callback_url}/appointment/book-appointment/payment/callback`,
                amount: amount,
                currency: "BDT",
                intent: "sale",
                merchantInvoiceNumber: existingAppointment.id,
            }),
        },
    );

    const bkashCreatePaymentResult = await bkashCreatePaymentResponse.json();

    if (!bkashCreatePaymentResponse.ok || !bkashCreatePaymentResult?.bkashURL || !bkashCreatePaymentResult?.paymentID) {
        throw new AppError(
            httpStatus.BAD_GATEWAY,
            bkashCreatePaymentResult?.statusMessage || "Failed to initiate bKash payment",
        );
    }

    await prisma.payment.update({
        where: {
            appointmentId: existingAppointment.id,
        },
        data: {
            merchantInvoiceNumber: bkashCreatePaymentResult.merchantInvoiceNumber ?? existingAppointment.id,
            gatewayResponse: bkashCreatePaymentResult,
            bkashPaymentId: bkashCreatePaymentResult.paymentID,
        },
    });

    return {
        paymentUrl: bkashCreatePaymentResult.bkashURL,
    };
};

const bookAppointmentCallback = async (query: Record<string, any>) => {
    const paymentId = query.paymentID as string | undefined;
    const status = query.status as string | undefined;

    if (!paymentId) {
        throw new AppError(httpStatus.BAD_REQUEST, "Payment Id Missing");
    }

    if (!status) {
        throw new AppError(httpStatus.BAD_REQUEST, "Payment Status is Missing");
    }

    if (status === "failure") {
        console.log("BKASH PAYMENT FAILURE:", {
            paymentId: paymentId,
            status: status,
            query: query,
        });

        await prisma.payment.updateMany({
            where: {
                bkashPaymentId: paymentId,
            },
            data: {
                status: PaymentStatus.FAILED,
                gatewayResponse: query,
            },
        });

        return {
            redirectUrl: `${config.frontend_url}/dashboard/my-appointments?status=failure`,
        };
    }

    if (status === "cancel") {
        console.log("BKASH PAYMENT CANCELLED:", {
            paymentId: paymentId,
            status: status,
            query: query,
        });

        await prisma.payment.updateMany({
            where: {
                bkashPaymentId: paymentId,
            },
            data: {
                status: PaymentStatus.CANCELLED,
                gatewayResponse: query,
            },
        });

        return {
            redirectUrl: `${config.frontend_url}/dashboard/my-appointments?status=cancel`,
        };
    }

    if (status !== "success") {
        console.log("BKASH PAYMENT UNKNOWN STATUS:", {
            paymentId: paymentId,
            status: status,
            query: query,
        });

        await prisma.payment.updateMany({
            where: {
                bkashPaymentId: paymentId,
            },
            data: {
                status: PaymentStatus.FAILED,
                gatewayResponse: query,
            },
        });

        return {
            redirectUrl: `${config.frontend_url}/dashboard/my-appointments?error=payment-failed`,
        };
    }

    const bkashIdToken = await getBkashIdToken();

    if (!bkashIdToken) {
        throw new AppError(httpStatus.BAD_GATEWAY, "No Bkash Access Token Found!");
    }

    const executedPaymentResponse = await fetch(
        `${config.bkash_base_url}/tokenized/checkout/execute`,
        {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Accept: "application/json",
                Authorization: bkashIdToken,
                "X-App-Key": config.bkash_app_key,
            },
            body: JSON.stringify({
                paymentID: paymentId,
            }),
        },
    );

    const executedPaymentResult = await executedPaymentResponse.json();

    console.log("BKASH PAYMENT SUCCESS:", {
        paymentId: paymentId,
        status: status,
        executedPaymentResult: executedPaymentResult,
    });

    const isExecuted =
        executedPaymentResponse.ok &&
        executedPaymentResult?.statusCode === "0000" &&
        executedPaymentResult?.transactionStatus === "Completed";

    if (!isExecuted) {
        console.log("BKASH PAYMENT EXECUTE FAILURE:", {
            paymentId: paymentId,
            status: status,
            executedPaymentResult: executedPaymentResult,
            query: query,
        });

        await prisma.payment.updateMany({
            where: {
                bkashPaymentId: paymentId,
            },
            data: {
                status: PaymentStatus.FAILED,
                gatewayResponse: executedPaymentResult,
            },
        });

        return {
            redirectUrl: `${config.frontend_url}/dashboard/my-appointments?status=failure`,
        };
    }

    const transactionResult = await prisma.$transaction(async (tx) => {
        const appointment = await tx.appointment.findUnique({
            where: {
                id: executedPaymentResult.merchantInvoiceNumber,
            },
            include: {
                schedule: true,
                patient: true,
                doctor: true,
            },
        });

        if (!appointment) {
            throw new AppError(httpStatus.NOT_FOUND, "Appointment Not Found!");
        }

        const alreadyBookedSlots = appointment.schedule.totalSlots - appointment.schedule.availableSlots;
        const serialNumber = alreadyBookedSlots + 1;

        const joiningTime = addMinutes(
            appointment.schedule.startDateTime,
            (serialNumber - 1) * 20,
        );

        await tx.appointment.update({
            where: {
                id: executedPaymentResult.merchantInvoiceNumber,
            },
            data: {
                status: AppointmentStatus.CONFIRMED,
                joiningTime,
                serialNumber,
            },
        });

        const newAvailableSlots = appointment.schedule.availableSlots - 1;

        await tx.schedule.update({
            where: {
                id: appointment.schedule.id,
            },
            data: {
                availableSlots: newAvailableSlots,
            },
        });

        await tx.payment.updateMany({
            where: {
                appointmentId: executedPaymentResult.merchantInvoiceNumber,
                bkashPaymentId: paymentId,
            },
            data: {
                status: PaymentStatus.PAID,
                bkashTrxId: executedPaymentResult.trxID,
                paidAt: executedPaymentResult.paymentExecuteTime,
                gatewayResponse: executedPaymentResult,
            },
        });

        return {
            appointment,
            joiningTime,
            serialNumber,
            redirectUrl: `${config.frontend_url}/dashboard/my-appointments?status=success`,
        };
    }, {
        maxWait: 10000,
        timeout: 30000,
    });

    try {
        const pdfDocument = new PDFDocument({ margin: 50 });
        const pdfChunks: Buffer[] = [];

        pdfDocument.on("data", (chunk: Buffer) => {
            pdfChunks.push(chunk);
        });

        const pdfReadyPromise = new Promise<Buffer>((resolve) => {
            pdfDocument.on("end", () => {
                resolve(Buffer.concat(pdfChunks));
            });
        });

        pdfDocument.fontSize(20).text("PH Healthcare System", { align: "center" });
        pdfDocument.fontSize(14).text("Appointment Invoice", { align: "center" });
        pdfDocument.moveDown(2);

        pdfDocument.fontSize(12).text(`Patient Name: ${(transactionResult.appointment.patient as { name?: string } | null)?.name}`);
        pdfDocument.text(`Patient Email: ${(transactionResult.appointment.patient as { email?: string } | null)?.email}`);
        pdfDocument.moveDown();

        pdfDocument.text(`Doctor Name: ${transactionResult.appointment.doctor?.name}`);
        pdfDocument.text(`Specialization: ${transactionResult.appointment.doctor?.specialization}`);
        pdfDocument.moveDown();

        pdfDocument.text(
            `Appointment Date: ${transactionResult.appointment.schedule.startDateTime.toDateString()}`,
        );
        pdfDocument.text(`Your Joining Time: ${transactionResult.joiningTime.toString()}`);
        pdfDocument.text(`Your Serial Number: ${transactionResult.serialNumber}`);
        pdfDocument.text(`Meeting Link: ${transactionResult.appointment.schedule.meetingLink}`);
        pdfDocument.moveDown();

        pdfDocument.text(`Amount Paid: ${executedPaymentResult.amount} BDT`);
        pdfDocument.text(`Payment Method: bKash`);
        pdfDocument.text(`Transaction Id: ${executedPaymentResult.trxID}`);
        pdfDocument.text(`Paid At: ${executedPaymentResult.paymentExecuteTime}`);

        pdfDocument.end();

        const pdfBuffer = await pdfReadyPromise;

        await transporter.sendMail({
            from: config.email_sender,
            to: (transactionResult.appointment.patient as { email: string }).email,
            subject: "Your Appointment Invoice - PH Healthcare System",
            text: "Thank you for booking an appointment. Please find your invoice attached.",
            attachments: [
                {
                    filename: "invoice.pdf",
                    content: pdfBuffer,
                },
            ],
        });
    } catch (error) {
        console.error("Failed to send appointment invoice email:", error);
    }

    return {
        redirectUrl: transactionResult.redirectUrl,
    };
};

const cancelAppointment = async (payload: ICancelAppointmentPayload, user: IRequestUser) => {
    const transactionResult = await prisma.$transaction(async (tx) => {
        const appointmentId = payload.appointmentId;

        const existingAppointment = await tx.appointment.findUnique({
            where: {
                id: appointmentId,
                patient: {
                    email: user.email,
                },
            },
            include: {
                payment: true,
                schedule: true,
            },
        });

        if (!existingAppointment) {
            throw new AppError(httpStatus.NOT_FOUND, "Appointment Does Not Exists");
        }

        if (
            existingAppointment.status === "ONGOING" ||
            existingAppointment.status === "COMPLETED"
        ) {
            throw new AppError(httpStatus.BAD_REQUEST, "Appointment Ongoing or Completed");
        }

        if (existingAppointment.status === "CANCELLED") {
            throw new AppError(httpStatus.BAD_REQUEST, "Appointment Already Cancelled");
        }

        const updatedAppointment = await tx.appointment.update({
            where: {
                id: existingAppointment.id,
            },
            data: {
                status: AppointmentStatus.CANCELLED,
            },
        });

        await tx.schedule.update({
            where: {
                id: existingAppointment.schedule.id,
            },
            data: {
                availableSlots: { increment: 1 },
            },
        });

        const now = new Date();
        const startDateTime = existingAppointment.schedule.startDateTime;
        const refundCutOffTime = subHours(startDateTime, 1);
        const isEligibleForRefund = isBefore(now, refundCutOffTime);

        if (isEligibleForRefund) {
            const bkashIdToken = await getBkashIdToken();

            if (!bkashIdToken) {
                throw new AppError(httpStatus.BAD_GATEWAY, "No Bkash Access Token Found!");
            }

            const bkashRefundPaymentResponse = await fetch(
                `${config.bkash_base_url}/tokenized/checkout/payment/refund`,
                {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        Accept: "application/json",
                        Authorization: bkashIdToken,
                        "X-App-Key": config.bkash_app_key,
                    },
                    body: JSON.stringify({
                        paymentID: existingAppointment.payment?.bkashPaymentId,
                        trxID: existingAppointment.payment?.bkashTrxId,
                        amount: existingAppointment.payment?.amount.toString(),
                        sku: "Appointment Cancellation",
                        reason: "Patient Cancelled The Appointment",
                    }),
                },
            );

            const bkashRefundPaymentResult = await bkashRefundPaymentResponse.json();

            await tx.payment.update({
                where: {
                    appointmentId: existingAppointment.id,
                },
                data: {
                    refundTrxId: bkashRefundPaymentResult.refundTrxID,
                    refundedAt: bkashRefundPaymentResult.completedTime,
                    refundAmount: bkashRefundPaymentResult.amount,
                    refundReason: "Patient Cancelled The Appointment",
                    status: PaymentStatus.REFUNDED,
                    gatewayResponse: bkashRefundPaymentResult,
                },
            });
        }

        const newPaymentInfo = await tx.payment.findUnique({
            where: {
                appointmentId: existingAppointment.id,
            },
        });

        return {
            appointment: updatedAppointment,
            payment: newPaymentInfo,
        };
    });

    return transactionResult;
};

// DOCTOR ONLY CONFIRMED => ONGOING => COMPLETED
const updateAppointmentStatus = async (
    appointmentId: string,
    payload: IUpdateAppointmentStatusPayload,
    user: IRequestUser,
) => {
    const doctor = await prisma.doctor.findUnique({
        where: { userId: user.userId },
    });

    if (!doctor) {
        throw new AppError(httpStatus.NOT_FOUND, "Doctor Profile Not Found");
    }

    const appointment = await prisma.appointment.findUnique({
        where: { id: appointmentId, doctorId: doctor.id },
    });

    if (!appointment) {
        throw new AppError(httpStatus.NOT_FOUND, "Appointment Not Found");
    }

    if (appointment.status === AppointmentStatus.COMPLETED) {
        throw new AppError(httpStatus.FORBIDDEN, "Appointment is already completed");
    }

    if (appointment.status === AppointmentStatus.CANCELLED) {
        throw new AppError(httpStatus.FORBIDDEN, "Appointment is already cancelled");
    }
    if (appointment.status === AppointmentStatus.PENDING) {
        throw new AppError(httpStatus.FORBIDDEN, "Appointment is Pending. You can change the status after appointment is confirmed");
    }

    if (appointment.status === AppointmentStatus.CONFIRMED) {
        if (payload.status !== "ONGOING") {
            throw new AppError(httpStatus.BAD_REQUEST, "Confirmed Appointment Must Be Ongoing At First");
        }

        await prisma.appointment.update({
            where: {
                id: appointment.id,
            },
            data: {
                status: AppointmentStatus.ONGOING,
            },
        });
    }

    if (appointment.status === AppointmentStatus.ONGOING) {
        if (payload.status !== "COMPLETED") {
            throw new AppError(httpStatus.BAD_REQUEST, "Ongoinf Appointment Must Be Complted.");
        }

        await prisma.appointment.update({
            where: {
                id: appointment.id,
            },
            data: {
                status: AppointmentStatus.COMPLETED,
            },
        });
    }

    const updatedAppointment = await prisma.appointment.findUnique({
        where: {
            id: appointment.id,
        },
    });

    return updatedAppointment;
};

// patient appointments
const getMyAppointments = async (query: IQuery, user: IRequestUser) => {
    const limit = query.limit ? Number(query.limit) : 10;
    const page = query.page ? Number(query.page) : 1;
    const skip = (page - 1) * limit;
    const sortBy = query.sortBy ? query.sortBy : "createdAt";
    const sortOrder = query.sortOrder ? query.sortOrder : "desc";

    const patient = await prisma.patient.findUnique({
        where: { userId: user.userId },
    });

    if (!patient) {
        throw new AppError(httpStatus.NOT_FOUND, "Patient Profile Not Found");
    }

    const andConditions: AppointmentWhereInput[] = [
        {
            patientId: patient.id,
        },
    ];

    if (query.status) {
        andConditions.push({ status: query.status });
    }

    const appointments = await prisma.appointment.findMany({
        where: { AND: andConditions },
        take: limit,
        skip,
        orderBy: { [sortBy]: sortOrder },
        include: {
            doctor: { select: { id: true, name: true, specialization: true } },
            schedule: true,
            payment: true,
        },
    });

    const total = await prisma.appointment.count({
        where: { AND: andConditions },
    });

    return {
        data: appointments,
        meta: {
            page,
            limit,
            total,
            totalPages: Math.ceil(total / limit),
        },
    };
};

// doctor appointments
const getDoctorAppointments = async (query: IQuery, user: IRequestUser) => {
    const limit = query.limit ? Number(query.limit) : 10;
    const page = query.page ? Number(query.page) : 1;
    const skip = (page - 1) * limit;
    const sortBy = query.sortBy ? query.sortBy : "createdAt";
    const sortOrder = query.sortOrder ? query.sortOrder : "desc";

    const doctor = await prisma.doctor.findUnique({
        where: { userId: user.userId },
    });

    if (!doctor) {
        throw new AppError(httpStatus.NOT_FOUND, "Doctor Profile Not Found");
    }

    const andConditions: AppointmentWhereInput[] = [
        {
            doctorId: doctor.id,
        },
    ];

    if (query.status) {
        andConditions.push({ status: query.status });
    }

    const appointments = await prisma.appointment.findMany({
        where: { AND: andConditions },
        take: limit,
        skip,
        orderBy: { [sortBy]: sortOrder },
        include: {
            patient: {
                select: { id: true, name: true, email: true, contactNumber: true },
            },
            schedule: true,
            payment: true,
        },
    });

    const total = await prisma.appointment.count({
        where: { AND: andConditions },
    });

    return {
        data: appointments,
        meta: {
            page,
            limit,
            total,
            totalPages: Math.ceil(total / limit),
        },
    };
};

// admin super admin
const getAllAppointments = async (query: IQuery) => {
    const limit = query.limit ? Number(query.limit) : 10;
    const page = query.page ? Number(query.page) : 1;
    const skip = (page - 1) * limit;
    const sortBy = query.sortBy ? query.sortBy : "createdAt";
    const sortOrder = query.sortOrder ? query.sortOrder : "desc";

    const andConditions: AppointmentWhereInput[] = [];

    if (query.status) {
        andConditions.push({ status: query.status });
    }

    if (query.doctorId) {
        andConditions.push({ doctorId: query.doctorId });
    }

    if (query.patientId) {
        andConditions.push({ patientId: query.patientId });
    }

    if (query.doctorEmail) {
        andConditions.push({
            doctor: {
                is: {
                    email: query.doctorEmail,
                },
            },
        });
    }
    if (query.patientEmail) {
        const patient = await prisma.patient.findFirst({
            where: { email: query.patientEmail },
            select: { id: true },
        });

        andConditions.push({ patientId: patient?.id ?? "" });
    }

    const appointments = await prisma.appointment.findMany({
        where: { AND: andConditions },
        take: limit,
        skip,
        orderBy: { [sortBy]: sortOrder },
        include: {
            patient: { select: { id: true, name: true, email: true } },
            doctor: { select: { id: true, name: true, specialization: true } },
            schedule: true,
            payment: true,
        },
    });

    const total = await prisma.appointment.count({
        where: { AND: andConditions },
    });

    return {
        data: appointments,
        meta: {
            page,
            limit,
            total,
            totalPages: Math.ceil(total / limit),
        },
    };
};

// for all loggedin user
const getSingleAppointment = async (appointmentId: string, user: IRequestUser) => {
    const appointment = await prisma.appointment.findUnique({
        where: { id: appointmentId },
        include: {
            patient: { select: { id: true, name: true, email: true, userId: true } },
            doctor: {
                select: { id: true, name: true, specialization: true, userId: true },
            },
            schedule: true,
            payment: true,
        },
    });

    if (!appointment) {
        throw new AppError(httpStatus.NOT_FOUND, "Appointment Not Found");
    }

    if (user.role === Role.PATIENT) {
        const patient = await prisma.patient.findUnique({
            where: { userId: user.userId },
            select: { id: true },
        });

        if (!patient || appointment.patientId !== patient.id) {
            throw new AppError(
                httpStatus.FORBIDDEN,
                "You Are Not Allowed To View This Appointment",
            );
        }
    }
    if (user.role === Role.DOCTOR) {
        if (appointment.doctor.userId !== user.userId) {
            throw new AppError(
                httpStatus.FORBIDDEN,
                "You Are Not Allowed To View This Appointment",
            );
        }
    }

    return appointment;
};

export const AppointmentServices = {
    bookAppointment,
    payAppointment,
    bookAppointmentCallback,
    cancelAppointment,
    updateAppointmentStatus,
    getMyAppointments,
    getDoctorAppointments,
    getAllAppointments,
    getSingleAppointment,
};

import { email } from "zod"
import { DoctorVerificationStatus, Role } from "../../generated/prisma/enums"
import config from "../config"
import { prisma } from "../lib/prisma"
import httpStatus from "http-status"
import { AppError } from "../utils/AppError"
import bcrypt from "bcryptjs"

export const seedSuperAdmin = async () => {
    try {
        const isSuperAdminExist = await prisma.user.findFirst({
            where: {
                role: Role.SUPER_ADMIN
            }
        })

        if(isSuperAdminExist){
            console.log("Super Admin Already Exist!");
            return;
        }

        const name = config.super_admin_name
        const email = config.super_admin_email
        const password = config.super_admin_password

        if(!name || !email || !password){
            throw new AppError(httpStatus.BAD_REQUEST, "Super Admin Name,Email,Password Missing In Env File!!")
        }

        const hashedPassword = await bcrypt.hash(password, Number(config.bcrypt_salt_rounds))

        const superAdmin = await prisma.user.create({
            data: {
                name,
                email,
                password: hashedPassword,
                role: Role.SUPER_ADMIN,
                needPasswordChange: false,
                emailVerified: true
            }
        })

        console.log("Super Admin Created:", superAdmin);

    } catch (error) {
        console.log("Error Seeding Super Admin:", error)

        await prisma.user.delete({
            where: {
                email: config.super_admin_email
            }
        })
    }
}

export const seedTesterAdmin = async () => {
    try {
        const isTesterAdminExist = await prisma.user.findUnique({
            where: {
                email: config.tester_admin_email
            }
        })

        if(isTesterAdminExist){
            console.log("Tester Admin Already Exist!");
            return;
        }

        const name = config.tester_admin_name
        const email = config.tester_admin_email
        const password = config.tester_admin_password

        if(!name || !email || !password){
            throw new AppError(httpStatus.BAD_REQUEST, "Tester Admin Name,Email,Password Missing In Env File!!")
        }

        const hashedPassword = await bcrypt.hash(password, Number(config.bcrypt_salt_rounds))

        const testerAdmin = await prisma.user.create({
            data: {
                name,
                email,
                password: hashedPassword,
                role: Role.ADMIN,
                needPasswordChange: false,
                emailVerified: true
            }
        })

        console.log("Tester Admin Created:", testerAdmin);

    } catch (error) {
        console.log("Error Seeding Super Admin:", error)

        await prisma.user.delete({
            where: {
                email: config.tester_admin_email
            }
        })
    }
}

export const seedTesterDoctor = async () => {
    try {
        const isTesterDoctorExist = await prisma.user.findUnique({
            where: {
                email: config.tester_doctor_email
            }
        })

        if(isTesterDoctorExist){
            console.log("Tester Doctor Already Exist!");
            return;
        }

        const name = config.tester_doctor_email
        const email = config.tester_doctor_email
        const password = config.tester_doctor_password

        if(!name || !email || !password){
            throw new AppError(httpStatus.BAD_REQUEST, "Tester Doctor Name,Email,Password Missing In Env File!!")
        }

        const hashedPassword = await bcrypt.hash(password, Number(config.bcrypt_salt_rounds))

        const testerDoctor = await prisma.user.create({
            data: {                                                                              
                name,
                email,
                password: hashedPassword,
                role: Role.DOCTOR,
                needPasswordChange: false,
                emailVerified: true,
                doctor: {
                    create: {
                        email,
                        name,
                        experienceYears: 5,
                        licenseNumber: "BMDC0000",
                        qualifications: "MBBS",
                        specialization: "Neurology",
                        verificationStatus:DoctorVerificationStatus.APPROVED
                    }
                }
            }
        })

        console.log("Tester Doctor Created:", testerDoctor);

    } catch (error) {
        console.log("Error Seeding Super Admin:", error)

        await prisma.user.delete({
            where: {
                email: config.tester_doctor_email
            }
        })
    }
}
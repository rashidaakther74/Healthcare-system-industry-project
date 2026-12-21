import type { Role } from "../../../generated/prisma/browser";
import { IRequestUser } from "../../interfaces";

export interface ILoginUserPayload {
	email: string;
	password: string;
}

export interface IRegisterPatientPayload {
	name: string;
	email: string;
	password: string;
	patient: {
		contactNumber ?: string
	}
}

export interface IVerifyEmailPayload {
	email: string;
	otp: string;
}

export type { IRequestUser };

export interface IGoogleLoginPayload {
	idToken: string;
}

export interface IForgotPasswordPayload{
	email: string
}

export interface IResetPasswordPayload{
	email: string
	otp: string
	newPassword: string
}
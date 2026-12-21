import { NextFunction, Request, Response, } from "express";
import { catchAsync } from "../../utils/catchAsync";
import { sendResponse } from "../../utils/sendResponse";
import httpStatus from "http-status";
import { AppError } from "../../utils/AppError";
import { UserServices } from "./user.service";

const uploadProfileImage = catchAsync(async (req: Request, res: Response, next: NextFunction) => {
    if(!req.file) {
        throw new AppError(httpStatus.BAD_REQUEST, "No file uploaded");
    }

    const userId = req.user?.userId;

    const result =await UserServices.uploadProfileImage(req.file?.buffer, userId!);
    sendResponse(res, {
        statusCode: httpStatus.OK,
        success: true,
        message: "Profile image uploaded successfully",
        data: result
    })
})

export const UserController = {
    uploadProfileImage
}
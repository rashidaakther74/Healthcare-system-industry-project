import type { Role } from "../../generated/prisma/enums";

export interface IQuery {
    searchTerm?: string
    page?: string
    limit?: string
    sortOrder?: string
    sortBy?: string

    //any other filter fields can be added here
    [key: string]: any
}

export interface IRequestUser {
    userId: string;
    email: string;
    name?: string | null;
    role: Role;
}
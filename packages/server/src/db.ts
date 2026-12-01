import { PrismaClient } from '@prisma/client';
import { metrics } from './metrics';

const globalForPrisma = global as unknown as { prisma: PrismaClient };

export const prisma =
    globalForPrisma.prisma ||
    new PrismaClient({
        log: ['warn', 'error'],
    });

// Count every query (models and raw SQL) for /internal/metrics: "queries per idle minute" is how we
// check that an idle server lets Neon's compute suspend.
if (!globalForPrisma.prisma) {
    prisma.$use(async (params, next) => {
        metrics.dbQuery(params.model, params.action);
        return next(params);
    });
}

if (process.env.NODE_ENV !== 'production') globalForPrisma.prisma = prisma;

export default prisma;

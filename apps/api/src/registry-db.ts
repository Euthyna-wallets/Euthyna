import type { PrismaClient } from "@euthyna/db";
import { getAddress } from "viem";

/**
 * What the API keeps of an organization's recipients and references. Suppliers registered by the
 * former console are still read as known recipients; new ones are the vault's payees, on chain.
 */
export class RegistryService {
  constructor(private readonly prisma: PrismaClient) {}

  /** Active supplier wallets on a chain: what `pay` accepts as a transfer recipient. */
  async activeSupplierWallets(organizationId: string, chainId: number) {
    const wallets = await this.prisma.supplierWallet.findMany({
      where: { organizationId, chainId, active: true, supplier: { active: true } },
      include: { supplier: true },
    });
    return wallets.map((wallet) => ({ id: wallet.supplier.id, name: wallet.supplier.name, address: getAddress(wallet.address) }));
  }

  async isConsumed(organizationId: string, reference: string): Promise<boolean> {
    const consumed = await this.prisma.consumedReference.findUnique({
      where: { organizationId_reference: { organizationId, reference } },
    });
    return consumed !== null;
  }

  async releaseReference(organizationId: string, reference: string): Promise<void> {
    await this.prisma.consumedReference.deleteMany({ where: { organizationId, reference } });
  }
}

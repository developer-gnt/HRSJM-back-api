import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { DonationEntity } from '../entities/donation.entity';
import { DonationRefundEntity } from '../entities/donation-refund.entity';
import { DonationPaymentEntity } from '../../donation-payments/entities/donation-payment.entity';
import { AccountingEntryEntity } from '../../accounting/entities/accounting-entry.entity';
import {
  EntryType,
  ReferenceType,
} from '../../accounting/enums/accounting.enums';
import { AccountingPostingService } from '../../accounting/services/accounting-posting.service';
import { PaymentStatus } from '../../../common/enums/payment-status.enum';
import { CreateDonationDto } from '../dto/create-donation.dto';
import { ListDonationsDto } from '../dto/list-donations.dto';
import { RefundDonationDto } from '../dto/refund-donation.dto';
import { AuditService } from '../../audit/services/audit.service';
import { ReceiptEntryEntity } from '../../receipt-entries/entities/receipt-entry.entity';
import { ReceiptStatus } from '../../receipt-entries/enums/receipt-entry.enums';
import { UserEntity } from '../../users/entities/user.entity';
import { EventEntity } from '../../events/entities/event.entity';
import { NotificationsService } from '../../notifications/services/notifications.service';
import { Optional } from '@nestjs/common';

@Injectable()
export class DonationsService {
  constructor(
    @InjectRepository(DonationEntity)
    private readonly donations: Repository<DonationEntity>,
    @InjectRepository(DonationPaymentEntity)
    private readonly payments: Repository<DonationPaymentEntity>,
    @InjectRepository(DonationRefundEntity)
    private readonly refunds: Repository<DonationRefundEntity>,
    private readonly posting: AccountingPostingService,
    private readonly dataSource: DataSource,
    private readonly audit: AuditService,
    @Optional()
    private readonly notifications?: NotificationsService,
  ) {}

  async create(
    dto: CreateDonationDto,
    actingUserId?: string,
  ): Promise<DonationEntity> {
    const rawUserId = actingUserId || dto.user_id || null;
    const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    const resolvedUserId = rawUserId && UUID_REGEX.test(rawUserId) ? rawUserId : null;
    let dbUserMobile = '';
    let dbUserName = '';
    let dbUserEmail = '';
    if (resolvedUserId && this.dataSource) {
      try {
        const usersRepo = this.dataSource.getRepository(UserEntity);
        const user = await usersRepo.findOne({ where: { id: resolvedUserId } });
        if (user) {
          dbUserMobile = user.mobile_number || '';
          dbUserName = user.full_name || '';
          dbUserEmail = user.email || '';
        }
      } catch {}
    }

    const targetEventId = dto.event_id || dto.eventId;
    if (targetEventId && this.dataSource) {
      try {
        const eventsRepo = this.dataSource.getRepository(EventEntity);
        const event = await eventsRepo.findOne({ where: { id: targetEventId } });
        if (event && !event.is_donation_enabled) {
          throw new BadRequestException(
            `Donations are currently disabled for event "${event.title}".`,
          );
        }
      } catch (err) {
        if (err instanceof BadRequestException) throw err;
      }
    }

    const mobile = dbUserMobile || dto.donor_mobile || dto.mobile_number || '';
    const email = dbUserEmail || dto.donor_email || dto.email || null;
    const cause = dto.cause || dto.campaign || 'General Donation';
    const donorName = (dbUserName || dto.donor_name || 'HRSJM Donor').trim();

    const status = (dto.status || '').toUpperCase() === 'SUCCESS' ? 'SUCCESS' : 'PENDING';

    const donation = this.donations.create({
      user_id: resolvedUserId,
      donor_name: donorName,
      donor_mobile: mobile.trim(),
      donor_email: email ? email.trim().toLowerCase() : null,
      cause: cause.trim(),
      amount: dto.amount,
      status,
      remark: dto.remark?.trim() || 'Donation from Web App',
      source: dto.source?.trim() || 'Web App',
      created_by: resolvedUserId,
      updated_by: resolvedUserId,
    });

    const saved = await this.donations.save(donation);

    await this.audit.record({
      event: 'donation.created',
      actorId: resolvedUserId,
      entityType: 'donations',
      entityId: saved.id,
      metadata: {
        userId: saved.user_id,
        donor_name: saved.donor_name,
        amount: saved.amount,
        cause: saved.cause,
        source: saved.source,
      },
    });

    if (this.notifications) {
      this.notifications
        .sendToAdmins(
          'New Donation Initiated 💰',
          `Donation of ₹${saved.amount} initiated for "${saved.cause}" by ${saved.donor_name}.`,
          actingUserId || undefined,
        )
        .catch(() => {});
    }

    return saved;
  }

  async list(dto: ListDonationsDto): Promise<{
    items: DonationEntity[];
    meta: { page: number; limit: number; total: number; totalPages: number };
  }> {
    const page = dto.page ?? 1;
    const limit = dto.limit ?? 20;

    const qb = this.donations
      .createQueryBuilder('donation')
      .orderBy('donation.created_at', 'DESC')
      .skip((page - 1) * limit)
      .take(limit);

    if (dto.status) {
      qb.andWhere('donation.status = :status', { status: dto.status });
    } else {
      qb.andWhere('donation.status != :pendingStatus', { pendingStatus: 'PENDING' });
    }

    if (dto.source) {
      qb.andWhere('LOWER(donation.source) = LOWER(:source)', { source: dto.source });
    }

    if (dto.search) {
      const term = `%${dto.search.toLowerCase()}%`;
      qb.andWhere(
        '(LOWER(donation.donor_name) LIKE :term OR LOWER(donation.donor_mobile) LIKE :term OR LOWER(donation.cause) LIKE :term OR LOWER(COALESCE(donation.source, \'\')) LIKE :term)',
        { term },
      );
    }

    const [items, total] = await qb.getManyAndCount();

    return {
      items,
      meta: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  async getById(
    id: string,
    isPrivileged = false,
    actingUserId?: string,
  ): Promise<DonationEntity> {
    const donation = await this.donations.findOne({ where: { id } });
    if (!donation) {
      throw new NotFoundException({
        message: 'Donation not found',
        code: 'DONATION_NOT_FOUND',
        details: { id },
      });
    }

    const isOwner = actingUserId && donation.user_id === actingUserId;
    if (!isPrivileged && !isOwner) {
      // Mask PII on public unauthenticated donation lookups
      if (donation.donor_mobile) {
        const m = donation.donor_mobile.trim();
        donation.donor_mobile =
          m.length >= 10 ? `${m.slice(0, 2)}******${m.slice(-2)}` : '******';
      }
      if (donation.donor_email) {
        const parts = donation.donor_email.split('@');
        donation.donor_email = `${parts[0].slice(0, 1)}***@${parts[1] || ''}`;
      }
    }

    return donation;
  }

  /**
   * Full refund of a verified donation (partial refunds are TBC — BRD §54 #21).
   * Reverses the original journal with a mirrored REVERSAL entry, marks the
   * payment and donation REFUNDED, and records the refund — all in one
   * transaction. Posted entries are immutable (never edited or deleted).
   */
  async refund(
    donationId: string,
    dto: RefundDonationDto,
    actingUserId: string,
  ): Promise<{
    donation: DonationEntity;
    payment: DonationPaymentEntity;
    refund: DonationRefundEntity;
    reversal_entry_number: string;
  }> {
    const donation = await this.donations.findOne({ where: { id: donationId } });
    if (!donation) {
      throw new NotFoundException({
        message: 'Donation not found',
        code: 'DONATION_NOT_FOUND',
        details: { donation_id: donationId },
      });
    }

    if (donation.status === 'REFUNDED') {
      throw new ConflictException({
        message: 'Donation has already been refunded',
        code: 'DONATION_ALREADY_REFUNDED',
        details: { donation_id: donationId },
      });
    }

    const payment = await this.payments.findOne({
      where: { donation_id: donationId, payment_status: PaymentStatus.SUCCESS },
      order: { payment_date: 'DESC' },
    });
    if (!payment) {
      throw new BadRequestException({
        message: 'Donation has no verified payment to refund',
        code: 'DONATION_NOT_REFUNDABLE',
        details: { donation_id: donationId },
      });
    }

    const result = await this.dataSource.transaction(async (manager) => {
      const journal = await manager.findOne(AccountingEntryEntity, {
        where: {
          reference_type: ReferenceType.DONATION_PAYMENT,
          reference_id: payment.id,
          entry_type: EntryType.JOURNAL,
        },
      });

      if (!journal) {
        throw new BadRequestException({
          message: 'No accounting journal found for this donation payment',
          code: 'DONATION_PAYMENT_JOURNAL_MISSING',
          details: { donation_id: donationId },
        });
      }

      const reversal = await this.posting.reverse(
        manager,
        journal.id,
        actingUserId,
      );

      payment.payment_status = PaymentStatus.REFUNDED;
      payment.updated_by = actingUserId;
      const savedPayment = await manager.save(DonationPaymentEntity, payment);

      donation.status = 'REFUNDED';
      donation.updated_by = actingUserId;
      const savedDonation = await manager.save(DonationEntity, donation);

      const refund = manager.create(DonationRefundEntity, {
        donation_payment_id: payment.id,
        amount: payment.amount,
        reason: dto.reason ?? null,
        reversed_entry_id: reversal.id,
        refunded_at: new Date(),
        created_by: actingUserId,
        updated_by: actingUserId,
      });
      const savedRefund = await manager.save(DonationRefundEntity, refund);

      // Cancel linked receipt voucher in receipt_entries if present
      const receiptEntry = await manager.findOne(ReceiptEntryEntity, {
        where: { accounting_entry_id: journal.id },
      });
      if (receiptEntry) {
        receiptEntry.status = ReceiptStatus.CANCELLED;
        receiptEntry.description = `${receiptEntry.description || ''} [CANCELLED - REFUNDED: ${dto.reason || 'Donation refunded'}]`.trim();
        receiptEntry.updated_by = actingUserId;
        await manager.save(ReceiptEntryEntity, receiptEntry);
      }

      return {
        donation: savedDonation,
        payment: savedPayment,
        refund: savedRefund,
        reversal,
      };
    });

    await this.audit.record({
      event: 'donation.refunded',
      actorId: actingUserId,
      entityType: 'donations',
      entityId: result.donation.id,
      metadata: {
        paymentId: result.payment.id,
        amount: result.payment.amount,
        reason: dto.reason ?? null,
        reversalEntryNumber: result.reversal.entry_number,
      },
    });

    return {
      donation: result.donation,
      payment: result.payment,
      refund: result.refund,
      reversal_entry_number: result.reversal.entry_number,
    };
  }
}

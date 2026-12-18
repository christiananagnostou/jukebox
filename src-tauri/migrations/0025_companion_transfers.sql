ALTER TABLE companion_devices ADD COLUMN transfer_account TEXT
    CHECK (transfer_account IS NULL OR length(transfer_account) = 32);

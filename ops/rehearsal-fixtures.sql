-- Synthetic only. Run in the temporary cluster from rehearse.mjs.
INSERT INTO profiles(id,clerk_user_id,email,full_name,role) VALUES
 ('staff','test-staff','staff@example.invalid','Staff','staff'),
 ('agent','test-agent','agent@example.invalid','Agent','agent'),
 ('user','test-user','user@example.invalid','User','user');
INSERT INTO staff_permissions(id,user_id,permission) VALUES('grant','staff','bookings');
INSERT INTO agents(id,user_id,business_name) VALUES ('a','agent','Example');
INSERT INTO agent_wallets(id,agent_id,balance) VALUES ('w','a',75000);
INSERT INTO packages(id,name,type,description,price,duration_days,departure_date,return_date,capacity,max_capacity,status,is_active)
 VALUES ('p','Test Umrah','umrah','test',25000,7,'2027-01-01','2027-01-08',10,10,'active',true);
INSERT INTO bookings(id,package_id,user_id,agent_id,reference,status,total_price,amount_paid)
 VALUES ('b','p','user','a','TEST-1','confirmed',25000,25000);
INSERT INTO payments(id,booking_id,user_id,method,amount,status,verified_at)
 VALUES ('t','b','user','wallet',25000,'verified',now());

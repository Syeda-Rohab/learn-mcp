CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
    sale_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    order_id TEXT NOT NULL,
    order_date DATE NOT NULL,
    customer_name TEXT NOT NULL,
    customer_email TEXT NOT NULL,
    customer_city TEXT NOT NULL,
    product_name TEXT NOT NULL,
    product_category TEXT NOT NULL,
    unit_price NUMERIC(10,2) NOT NULL,
    quantity INTEGER NOT NULL,
    total_amount NUMERIC(12,2) NOT NULL,
    org_id TEXT NOT NULL DEFAULT 'demo'
);

INSERT INTO staging.flat_sales
(order_id, order_date, customer_name, customer_email, customer_city,
 product_name, product_category, unit_price, quantity, total_amount)
VALUES
('ORD-001','2026-01-05','Ayesha Khan','ayesha@example.com','Karachi','Notebook','Stationery',250,2,500),
('ORD-001','2026-01-05','Ayesha Khan','ayesha@example.com','Karachi','Pen Set','Stationery',150,1,150),
('ORD-002','2026-01-08','Ali Ahmed','ali@example.com','Lahore','Desk Lamp','Electronics',1800,1,1800),
('ORD-003','2026-01-12','Sara Malik','sara@example.com','Islamabad','Water Bottle','Accessories',600,2,1200),
('ORD-004','2026-02-02','Usman Raza','usman@example.com','Karachi','Office Chair','Furniture',8500,1,8500),
('ORD-005','2026-02-11','Hina Noor','hina@example.com','Lahore','Notebook, Pen Set','Stationery',400,1,400),
('ORD-006','2026-03-03','Bilal Khan','bilal@example.com','Multan','USB Hub','Electronics',2200,1,2200),
('ORD-007','2026-03-14','Ayesha Khan','ayesha@example.com','Karachi','Desk Lamp','Electronics',1800,2,3600),
('ORD-008','2026-04-01','Zara Iqbal','zara@example.com','Peshawar','Storage Box','Storage',950,3,2850),
('ORD-009','2026-04-17','Hamza Ali','hamza@example.com','Quetta','Notebook','Stationery',250,4,1000);
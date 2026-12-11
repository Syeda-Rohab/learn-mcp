BEGIN;

CREATE TABLE public.customers (
  org_id TEXT NOT NULL,
  customer_id BIGINT GENERATED ALWAYS AS IDENTITY,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, customer_email)
);

CREATE TABLE public.categories (
  org_id TEXT NOT NULL,
  category_id BIGINT GENERATED ALWAYS AS IDENTITY,
  category_name TEXT NOT NULL,
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, category_name)
);

CREATE TABLE public.products (
  org_id TEXT NOT NULL,
  product_id BIGINT GENERATED ALWAYS AS IDENTITY,
  product_name TEXT NOT NULL,
  category_id BIGINT NOT NULL,
  current_price NUMERIC(10,2) NOT NULL CHECK (current_price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, product_name),
  FOREIGN KEY (org_id, category_id)
    REFERENCES public.categories(org_id, category_id)
);

CREATE TABLE public.orders (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  customer_id BIGINT NOT NULL,
  order_date DATE NOT NULL,
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id)
    REFERENCES public.customers(org_id, customer_id)
);

CREATE TABLE public.order_items (
  org_id TEXT NOT NULL,
  order_item_id BIGINT GENERATED ALWAYS AS IDENTITY,
  order_id TEXT NOT NULL,
  product_id BIGINT NOT NULL,
  unit_price NUMERIC(10,2) NOT NULL CHECK (unit_price >= 0),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_item_id),
  FOREIGN KEY (org_id, order_id)
    REFERENCES public.orders(org_id, order_id),
  FOREIGN KEY (org_id, product_id)
    REFERENCES public.products(org_id, product_id)
);

INSERT INTO public.customers
(org_id, customer_name, customer_email, customer_city)
SELECT DISTINCT org_id, customer_name, customer_email, customer_city
FROM staging.flat_sales
ON CONFLICT (org_id, customer_email) DO NOTHING;

INSERT INTO public.categories (org_id, category_name)
SELECT DISTINCT org_id, product_category
FROM staging.flat_sales
ON CONFLICT (org_id, category_name) DO NOTHING;

INSERT INTO public.products
(org_id, product_name, category_id, current_price)
SELECT DISTINCT
  f.org_id, f.product_name, c.category_id, f.unit_price
FROM staging.flat_sales f
JOIN public.categories c
  ON c.org_id = f.org_id
 AND c.category_name = f.product_category
WHERE f.product_name NOT LIKE '%,%'
ON CONFLICT (org_id, product_name) DO NOTHING;

INSERT INTO public.orders (org_id, order_id, customer_id, order_date)
SELECT DISTINCT
  f.org_id, f.order_id, c.customer_id, f.order_date
FROM staging.flat_sales f
JOIN public.customers c
  ON c.org_id = f.org_id
 AND c.customer_email = f.customer_email
ON CONFLICT (org_id, order_id) DO NOTHING;

INSERT INTO public.order_items
(org_id, order_id, product_id, unit_price, quantity)
SELECT
  f.org_id, f.order_id, p.product_id, f.unit_price, f.quantity
FROM staging.flat_sales f
JOIN public.products p
  ON p.org_id = f.org_id
 AND p.product_name = f.product_name
WHERE f.product_name NOT LIKE '%,%';

COMMIT;
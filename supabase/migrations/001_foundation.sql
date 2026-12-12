-- profiles: extends auth.users with app roles and approval status
CREATE TABLE public.profiles (
  id         UUID         REFERENCES auth.users(id) ON DELETE CASCADE PRIMARY KEY,
  email      TEXT         NOT NULL,
  full_name  TEXT,
  roles      TEXT[]       NOT NULL DEFAULT '{}',
  status     TEXT         NOT NULL DEFAULT 'pending'
               CHECK (status IN ('pending', 'active', 'inactive')),
  created_at TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;

-- All authenticated users can read profiles (roles/status aren't sensitive)
CREATE POLICY "authenticated_read_all" ON public.profiles
  FOR SELECT TO authenticated USING (true);

-- Admins can update any profile (approve, assign roles, change status)
CREATE POLICY "admins_update_all" ON public.profiles
  FOR UPDATE TO authenticated USING (
    (SELECT roles FROM public.profiles WHERE id = auth.uid()) @> ARRAY['admin']::text[]
  );

-- Auto-create a profile row when a user signs up via Google OAuth
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO public.profiles (id, email, full_name)
  VALUES (
    NEW.id,
    NEW.email,
    NEW.raw_user_meta_data ->> 'full_name'
  );
  RETURN NEW;
END;
$$;

CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();

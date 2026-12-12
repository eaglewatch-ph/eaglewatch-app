-- One-time remap of legacy Glide-imported educational_attainment values onto
-- the new 7-option set (Highschool Graduate, 1st-4th yr college, College
-- Graduate, Post Graduate). 31 rows with no clean mapping (Military - 1st/2nd
-- Year, College Level) are NULLed so admins are prompted to re-pick on next
-- edit.

UPDATE public.employees SET educational_attainment = '1st yr college'      WHERE educational_attainment = 'College/Vocational - 1st Year';
UPDATE public.employees SET educational_attainment = '2nd yr college'      WHERE educational_attainment = 'College/Vocational - 2nd Year';
UPDATE public.employees SET educational_attainment = '3rd yr college'      WHERE educational_attainment = 'College/Vocational - 3rd Year';
UPDATE public.employees SET educational_attainment = '4th yr college'      WHERE educational_attainment = 'College/Vocational - 4th Year';
UPDATE public.employees SET educational_attainment = 'Highschool Graduate' WHERE educational_attainment = 'High School Graduate';
UPDATE public.employees SET educational_attainment = NULL                  WHERE educational_attainment IN ('College Level', 'Military - 1st Year', 'Military - 2nd Year');

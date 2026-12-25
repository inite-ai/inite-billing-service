import { NextResponse } from 'next/server';
import { problem } from '@/lib/problem';

export async function POST() {
  try {
    const response = NextResponse.json({ success: true });

    response.cookies.set('access_token', '', {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 0,
      path: '/',
    });

    response.cookies.set('refresh_token', '', {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 0,
      path: '/',
    });

    return response;
  } catch (error) {
    console.error('Logout error:', error);
    return problem(500, 'internal_error', 'Internal server error');
  }
}
